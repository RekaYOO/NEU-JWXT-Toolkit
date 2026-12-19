package campus

import (
	"context"
	"errors"
	"net/http"
	"testing"
)

func TestResearchHTTPRecovery(t *testing.T) {
	const path = "https://jwxt.neu.edu.cn/jwapp/sys/kyxlneu/modules/kyxl/xszjcxlb.do"
	for _, mode := range []string{"direct", "webvpn"} {
		for _, code := range []int{401, 403, 500} {
			client, _ := NewClient("student")
			client.setStatus(true, mode)
			count := 0
			client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
				count++
				if count == 1 {
					return mockResponse(r, code, ""), nil
				}
				return mockResponse(r, 403, `{"msg":"请先登录"}`), nil
			})
			_, err := client.Request(context.Background(), "POST", path, nil)
			retry, err := client.CheckReadFailure(context.Background(), path, err)
			var failure *Error
			active, _ := client.Status()
			if retry || active || !errors.As(err, &failure) || (failure.Code != "AUTH_REQUIRED" && failure.Code != "AUTH_EXPIRED") {
				t.Fatal(mode, code, err)
			}
		}
	}
}

func TestReadProbeCoalescesAndSkipsMutations(t *testing.T) {
	client, _ := NewClient("student")
	client.setStatus(true, "direct")
	count := 0
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		count++
		return mockResponse(r, 200, `{"code":"0","datas":{"userId":"student"}}`), nil
	})
	err := &Error{Code: "UPSTREAM_HTTP_ERROR", upstreamStatus: 500}
	for i, path := range []string{"api/kyxl/ktbm/save.do", "modules/kyxl/xszjcxlb.do", "modules/kyxl/xszjcxlb.do", "modules/kyxl/yqrktcxlb.do", "modules/kyxl/xszjcxlb.do"} {
		retry, _ := client.CheckReadFailure(context.Background(), "https://jwxt.neu.edu.cn/jwapp/sys/kyxlneu/"+path, err)
		if retry != (i == 1 || i == 3) || count != []int{0, 1, 1, 3, 3}[i] {
			t.Fatal(i, count, retry)
		}
	}
}

func TestRepeatedReadAndIdentityFailuresRequireRecovery(t *testing.T) {
	for _, homeStatus := range []int{200, 500} {
		client, _ := NewClient("student")
		client.setStatus(true, "direct")
		client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.String() == primaryService {
				return mockResponse(r, homeStatus, ""), nil
			}
			return mockResponse(r, 500, ""), nil
		})
		original := &Error{Code: "UPSTREAM_HTTP_ERROR", upstreamStatus: 500}
		for i, endpoint := range []string{"xszjcxlb", "yqrktcxlb"} {
			retry, err := client.CheckReadFailure(context.Background(), "https://jwxt.neu.edu.cn/jwapp/sys/kyxlneu/modules/kyxl/"+endpoint+".do", original)
			active, _ := client.Status()
			var failure *Error
			if retry || active != (i == 0) || !errors.As(err, &failure) || failure.Code != []string{"UPSTREAM_HTTP_ERROR", "AUTH_REQUIRED"}[i] {
				t.Fatal(homeStatus, i, active, err)
			}
		}
	}
}

func TestSharedHTTPFailureReopensAcademicHome(t *testing.T) {
	client, _ := NewClient("student")
	client.setStatus(true, "direct")
	calls := 0
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		switch calls {
		case 1:
			return mockResponse(r, 500, ""), nil
		case 2:
			if r.URL.String() != primaryService {
				t.Fatalf("expected academic homepage")
			}
			return mockResponse(r, 200, ""), nil
		default:
			return mockResponse(r, 200, `{"code":0,"datas":{"userId":"student"}}`), nil
		}
	})
	original := &Error{Code: "UPSTREAM_HTTP_ERROR", upstreamStatus: 500}
	for i, endpoint := range []string{"xszjcxlb", "yqrktcxlb"} {
		retry, _ := client.CheckReadFailure(context.Background(), "https://jwxt.neu.edu.cn/jwapp/sys/kyxlneu/modules/kyxl/"+endpoint+".do", original)
		if retry != (i == 1) {
			t.Fatal(i, retry)
		}
	}
	if calls != 3 {
		t.Fatal(calls)
	}
}
