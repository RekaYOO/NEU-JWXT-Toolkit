package academic

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

func TestJWXKSelectedPartialFeedsAndSecretProjection(t *testing.T) {
	calls := 0
	requester := serviceRequestFunc(func(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
		calls++
		if input.Path == "/xsxk/elective/user" {
			return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round","typeCode":"04","schoolTerm":"term"}]}}}`), nil
		}
		if input.ReadOnly || !input.PreserveSessionOnAuth {
			t.Fatal("optional feed can reset active batch", input)
		}
		if input.Path == "/xsxk/elective/select" {
			return nil, &campus.Error{Code: "SERVICE_AUTH_REQUIRED"}
		}
		if input.Path == "/xsxk/volunteer/select" {
			return []byte(`{"code":200,"data":[{"JXBID":"class","KCH":"C","teachingClassType":"FANKC","QZXKRS":2,"KRL":10,"batchCode":"old","secretVal":"sensitive-value"}]}`), nil
		}
		return []byte(`{"code":200,"data":[]}`), nil
	})
	result, err := FetchJWXKSelected(context.Background(), requester, "direct", "round")
	if err != nil || calls != 5 || result["complete"] != false {
		t.Fatal(result, err, calls)
	}
	course := result["volunteered"].([]map[string]any)[0]
	if course["operation_allowed"] != true || course["current_batch_record"] != false || course["selection_source"] != "fakcyx" {
		t.Fatal(course)
	}
	encoded, _ := json.Marshal(result)
	if strings.Contains(string(encoded), "sensitive-value") || strings.Contains(string(encoded), "secretVal") {
		t.Fatal("operation secret exposed")
	}
}

func TestSelectedReactivatesOnlyIfEverySourceRejectedSession(t *testing.T) {
	for _, kind := range []string{"restored", "still-expired", "rate-limited"} {
		activations, reads := 0, 0
		requester := serviceRequestFunc(func(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
			if input.Path == "/xsxk/elective/user" {
				if input.RefreshSession != (activations == 1) || input.Form.Get("batchId") != "round" {
					t.Fatal("bad activation")
				}
				activations++
				return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round","typeCode":"04"}]}}}`), nil
			}
			reads++
			if kind == "rate-limited" && reads == 2 {
				return nil, &campus.Error{Code: "SERVICE_RATE_LIMIT"}
			}
			if activations == 1 || kind == "still-expired" {
				return nil, &campus.Error{Code: "SERVICE_AUTH_REQUIRED"}
			}
			return []byte(`{"code":200,"data":[]}`), nil
		})
		result, err := FetchJWXKSelected(context.Background(), requester, "webvpn", "round")
		if kind == "rate-limited" {
			if failure, ok := err.(*campus.Error); !ok || failure.Code != "SERVICE_RATE_LIMIT" || activations != 1 {
				t.Fatal(err, activations)
			}
		} else if activations != 2 || reads != 8 || (err == nil) != (kind == "restored") || err == nil && result["complete"] != true {
			t.Fatal(kind, err, reads, activations)
		}
	}
}

func TestJWXKRecordClassificationPrecedence(t *testing.T) {
	for _, test := range []struct {
		name, mode, feed       string
		participants, capacity any
		official               bool
		batch, term            string
		allowed                bool
	}{
		{"zero sentinel overrides material", "04", "volunteered", 0, 0, true, "old", "old", false},
		{"wrong feed overrides material", "02", "volunteered", 2, 10, true, "round", "term", false},
		{"different semester overrides material", "04", "volunteered", 2, 10, true, "old", "old", false},
		{"old batch", "02", "selected", 2, 10, false, "old", "term", false},
		{"old term", "02", "selected", 2, 10, false, "round", "old", false},
		{"missing counts not zero sentinel", "04", "volunteered", nil, nil, true, "", "", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			row := map[string]any{"selected_count": test.participants, "weight_participant_count": test.participants, "capacity": test.capacity, "official_operation_available": test.official, "record_batch_code": test.batch, "record_term_code": test.term}
			ClassifyJWXKRecord(row, test.mode, "round", "term", test.feed)
			if row["operation_allowed"] != test.allowed || row["current_batch_record"] != test.allowed {
				t.Fatal(row)
			}
		})
	}
}

func TestJWXKSelectedUsesOriginBatchAndProtectsSemesterCourses(t *testing.T) {
	calls := 0
	requester := serviceRequestFunc(func(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
		calls++
		switch input.Path {
		case "/xsxk/elective/user":
			return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"grab","typeCode":"02","schoolTerm":"term"},{"code":"weight","typeCode":"04","schoolTerm":"term"}]}}}`), nil
		case "/xsxk/elective/select":
			return []byte(`{"code":200,"data":[
				{"JXBID":"A","KCH":"a","teachingClassType":"FANKC","electiveBatchCode":"grab","schoolTerm":"term","KRL":40,"YXRS":23,"SFYX":"1","SFKT":"1","secretVal":"private"},
				{"JXBID":"B","KCH":"b","schoolTerm":"term","KRL":0,"YXRS":0,"SFYX":"1","SFKT":"0","secretVal":"private"},
				{"JXBID":"C","KCH":"c","schoolTerm":"past","KRL":30,"YXRS":6,"SFYX":"1","secretVal":"private"}
			]}`), nil
		case "/xsxk/volunteer/select":
			return []byte(`{"code":200,"data":[{"KCH":"d","tcList":[{"JXBID":"D","teachingClassType":"FANKC","electiveBatchCode":"weight","schoolTerm":"term","KRL":40,"YXRS":5,"QZXKRS":37,"TRQZ":15,"secretVal":"private"}]}]}`), nil
		case "/xsxk/volunteer/xgxk/select":
			return []byte(`{"code":200,"data":[{"KCH":"a","JXBID":"A","electiveBatchCode":"grab","schoolTerm":"term","KRL":40,"YXRS":23,"secretVal":"private"}]}`), nil
		default:
			return []byte(`{"code":200,"data":[]}`), nil
		}
	})
	ctx := context.Background()
	results, err := FetchJWXKSelected(ctx, requester, "direct", "weight")
	if err != nil || calls != 5 {
		t.Fatal(err, calls)
	}
	selected := results["selected"].([]map[string]any)
	bids := results["volunteered"].([]map[string]any)
	if len(selected) != 3 || len(bids) != 2 {
		t.Fatal(results)
	}
	if selected[0]["operation_allowed"] != true || bids[1]["operation_allowed"] != false {
		t.Fatal("only the explicitly withdrawable enrollment can be removed", selected[0], bids[1])
	}
	for _, course := range []map[string]any{selected[0], bids[1]} {
		if course["record_batch_relation"] != "other" || course["record_selection_type_code"] != "02" || course["current_batch_record"] != false {
			t.Fatal(course)
		}
	}
	if selected[0]["confirmed_for_term"] != true || selected[1]["confirmed_for_term"] != true || selected[2]["confirmed_for_term"] != false || selected[2]["record_batch_relation"] != "other_term" {
		t.Fatal(selected)
	}
	if selected[1]["record_batch_relation"] != "unknown" || selected[1]["record_selection_type_code"] != "" || selected[1]["operation_allowed"] != false {
		t.Fatal(selected[1])
	}
	if bids[0]["record_selection_type_code"] != "04" || bids[0]["current_batch_record"] != true || bids[0]["operation_allowed"] != true || bids[0]["capacity"] != 35 || bids[0]["devoted_weight"] != 15 {
		t.Fatal(bids[0])
	}
	EnrichJWXKSelected(results, map[string]map[string]any{
		"A": {"course_code": "a", "capacity": 8, "weight_participant_count": 50, "exam_type": "考试"},
		"B": {"course_code": "b", "capacity": 100},
		"D": {"course_code": "d", "capacity": 35, "weight_participant_count": 42, "exam_type": "考查", "exam_type_code": "02"},
	})
	if Text(selected[0]["exam_type"]) != "" || bids[0]["exam_type"] != "考查" || bids[0]["exam_type_code"] != "02" {
		t.Fatal("only enrich assessment for the current batch", results)
	}
	if selected[0]["capacity"] != 40 || selected[0]["weight_participant_count"] != nil || selected[1]["capacity"] != 0 || bids[0]["weight_participant_count"] != 42 {
		t.Fatal(results)
	}
	encoded, _ := json.Marshal(results)
	if strings.Contains(string(encoded), "private") {
		t.Fatal("nested operation material exposed")
	}
	grab, err := FetchJWXKGrabResults(ctx, requester, "direct", "grab")
	if err != nil || calls != 7 {
		t.Fatal(err, calls)
	}
	rows := grab["selected"].([]map[string]any)
	if rows[0]["current_batch_record"] != true || rows[0]["operation_allowed"] != true || rows[1]["current_batch_record"] != false || rows[2]["operation_allowed"] != false {
		t.Fatal(rows)
	}
}

func TestGrabSkipsSemesterDuplicateBeforeCheckingOrDropping(t *testing.T) {
	batch := map[string]any{"code": "grab", "selection_type_code": "02", "term_code": "term", "state": "active", "account_selectable": true}
	row := map[string]any{"KCH": "ALREADY", "JXBID": "other", "electiveBatchCode": "weight", "schoolTerm": "term", "SFYX": "1", "secretVal": "private"}
	course := jwxkResultCourse(row, map[string]jwxkRecordBatch{"grab": {mode: "02"}, "weight": {mode: "04"}}, "grab", "term", "selected", "yxkcyx")
	selected := map[string]any{"selected": []map[string]any{course}, "unavailable_feeds": []string{}, "term_code": "term", "selection_type_code": "02"}
	input := JWXKSelect{Batch: "grab", Scope: "FANKC", Class: "new", Course: "ALREADY"}
	requester := serviceRequestFunc(func(_ context.Context, req campus.ServiceRequest) ([]byte, error) {
		t.Fatalf("unexpected official request %s", req.Path)
		return nil, nil
	})
	for _, upgrade := range []bool{false, true} {
		check := GrabCheck{Batch: batch, Selected: selected, Deadline: time.Now().Add(time.Minute)}
		var err error
		if upgrade {
			err = check.ProbeUpgrade(context.Background(), requester, "direct", input, "backup")
		} else {
			_, err = check.Prepare(context.Background(), requester, "direct", input)
		}
		if err != nil || check.Blocked == nil || check.Blocked.Failure != "UNAVAILABLE" || check.Blocked.State != "not_sent" {
			t.Fatal(upgrade, check.Blocked, err)
		}
	}
}

func TestJWXKRecordCurrentAndWithdrawableAreIndependent(t *testing.T) {
	types := map[string]jwxkRecordBatch{"round": {mode: "02"}, "prior": {mode: "02"}, "weight": {mode: "04", term: "term"}}
	row := map[string]any{"KCH": "C", "JXBID": "class", "teachingClassType": "FANKC", "electiveBatchCode": "round", "schoolTerm": "term", "KRL": 40, "YXRS": 35, "secretVal": "private", "SFKT": "0"}
	classify := func() map[string]any { return jwxkResultCourse(row, types, "round", "term", "selected", "yxkcyx") }
	if c := classify(); c["current_batch_record"] != true || c["operation_allowed"] != false {
		t.Fatal(c)
	}
	row["electiveBatchCode"], row["SFKT"] = "prior", "1"
	if c := classify(); c["current_batch_record"] != false || c["operation_allowed"] != true || c["record_batch_relation"] != "other" {
		t.Fatal(c)
	}
	row["electiveBatchCode"] = "weight"
	delete(row, "schoolTerm")
	if c := classify(); c["current_batch_record"] != false || c["operation_allowed"] != true || c["record_selection_type_code"] != "04" {
		t.Fatal(c)
	}
	delete(row, "SFKT")
	if c := classify(); c["current_batch_record"] != false || c["operation_allowed"] != false || c["record_selection_type_code"] != "04" {
		t.Fatal(c)
	}
}

func TestJWXKCrossModeBidRequiresExplicitPermissionAndPositiveBid(t *testing.T) {
	types := map[string]jwxkRecordBatch{"grab": {mode: "02", term: "term"}, "weight": {mode: "04", term: "term"}}
	row := map[string]any{"KCH": "C", "JXBID": "class", "teachingClassType": "FANKC", "electiveBatchCode": "weight", "SFKT": "1", "secretVal": "fixture", "TRQZ": 15}
	classify := func() map[string]any { return jwxkResultCourse(row, types, "grab", "term", "volunteered", "fakcyx") }
	if c := classify(); c["operation_allowed"] != true || c["current_batch_record"] != false || c["confirmed_for_term"] != false {
		t.Fatal(c)
	}
	for key, value := range map[string]any{"TRQZ": 0, "SFKT": nil, "electiveBatchCode": "grab", "schoolTerm": "past", "secretVal": ""} {
		original := row[key]
		row[key] = value
		if c := classify(); c["operation_allowed"] != false || (c["check_original_bid"] == true) != (key == "SFKT") {
			t.Fatal(key, c)
		}
		row[key] = original
	}
}

func TestJWXKSelectedNullVolunteerIsNotAnEmptyList(t *testing.T) {
	requester := serviceRequestFunc(func(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
		switch input.Path {
		case "/xsxk/elective/user":
			return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round","typeCode":"04","schoolTerm":"term"}]}}}`), nil
		case "/xsxk/volunteer/xgxk/select":
			return []byte(`{"code":200,"data":null}`), nil
		default:
			return []byte(`{"code":200,"data":[]}`), nil
		}
	})
	result, err := FetchJWXKSelected(context.Background(), requester, "direct", "round")
	if err != nil || result["complete"] != false || strings.Join(result["unavailable_feeds"].([]string), ",") != "general_volunteered" {
		t.Fatal(result, err)
	}
	verified, _, err := VerifyJWXKDeselection(context.Background(), requester, "direct", JWXKDeselect{Batch: "round", Class: "class", Source: "xgxkyx"})
	if err != nil || verified {
		t.Fatal(verified, err)
	}
}

func TestJWXKSelectedEnrichmentKeepsScheduleWhenCatalogHasNone(t *testing.T) {
	row := map[string]any{"KCH": "A", "JXBID": "class", "KRL": 40, "YXRS": 35, "secretVal": "fixture", "electiveBatchCode": "round"}
	course := jwxkResultCourse(row, map[string]jwxkRecordBatch{"round": {mode: "02"}}, "round", "term", "selected", "yxkcyx")
	if course["current_batch_record"] != true || course["operation_allowed"] != false {
		t.Fatal("missing submission scope should be read-only", course)
	}
	course["schedules"] = []map[string]any{{"weekday": 4}}
	selected := map[string]any{"selected": []map[string]any{course}, "volunteered": []map[string]any{}, "withdrawal": []map[string]any{}}
	EnrichJWXKSelected(selected, map[string]map[string]any{"class": {"course_code": "A", "selected_count": 37, "schedules": []map[string]any{}}})
	if course["selected_count"] != 37 || len(course["schedules"].([]map[string]any)) != 1 {
		t.Fatal(course)
	}
}

func TestJWXKSelectedAllFailuresDoNotBecomeEmptyResults(t *testing.T) {
	requester := serviceRequestFunc(func(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
		if input.Path == "/xsxk/elective/user" {
			return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round"}]}}}`), nil
		}
		return []byte(`{"code":401,"msg":"不适用"}`), nil
	})
	if result, err := FetchJWXKSelected(context.Background(), requester, "direct", "round"); err == nil || result != nil {
		t.Fatal(result, err)
	}
}
