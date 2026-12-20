package academic

import (
	"context"
	"errors"
	"net/url"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

// Temporary attachments and their parent forms have distinct success contracts.
func ResearchUploadResult(body []byte, err error) string {
	return researchWriteResult(body, err, "")
}

func researchWriteResult(body []byte, err error, action string) string {
	upload := action == ""
	var failure *campus.Error
	if errors.As(err, &failure) {
		switch failure.Code {
		case "AUTH_REQUIRED", "SERVICE_RATE_LIMIT":
			return "paused"
		case "AUTH_EXPIRED":
			// A redirect after sending the form can mask a completed save.
			if upload {
				return "paused"
			}
			return "unknown"
		}
		switch failure.UpstreamStatus() {
		case 403, 404, 405:
			return "unavailable"
		}
	}
	if err != nil {
		return "unknown"
	}
	result, err := Decode(body)
	if err != nil {
		return "unknown"
	}
	if upload && result["success"] == true {
		return "confirmed"
	}
	ext := Object(Object(Object(result["datas"])[action])["extParams"])
	code := Text(result["code"])
	if !upload && code == "0" && (len(ext) == 0 || Text(ext["code"]) == "1") {
		return "confirmed"
	}
	for _, obj := range []map[string]any{result, ext} {
		msg := Text(obj["msg"]) + Text(obj["message"]) + Text(obj["detailMessage"])
		for _, hint := range []string{"未开放", "尚未开放", "未开启", "未开始", "不在开放", "已关闭", "已截止", "已结束", "不在填报", "未到填报", "不在上传", "不在填写", "暂未开通"} {
			if strings.Contains(msg, hint) {
				return "closed"
			}
		}
	}
	if result["success"] == false || code == "1" || len(ext) > 0 && Text(ext["code"]) == "0" {
		return "rejected"
	}
	return "unknown"
}

func SaveResearchJournal(ctx context.Context, requester Requester, record, token string, fields map[string]string) string {
	form := url.Values{"WID": {""}, "BMWID": {record}, "PYZT": {""}, "PYZT_DISPLAY": {""}, "PX": {""}, "FJ": {token}}
	for _, key := range []string{"KYXLKSSJ", "KYXLJSSJ", "JSZDKSSJ", "JSZDJSSJ", "XLNR"} {
		form.Set(key, fields[key])
	}
	body, err := requester.Request(ctx, "POST", researchBase+"api/kyxl/yqrkt/saveXszj.do", form)
	return researchWriteResult(body, err, "saveXszj")
}

func SaveResearchSummary(ctx context.Context, requester Requester, record, token string) string {
	form := url.Values{"WID": {record}, "XXZJFJ": {token}}
	body, err := requester.Request(ctx, "POST", researchBase+"api/kyxl/yqrkt/saveXszjfj.do", form)
	return researchWriteResult(body, err, "saveXszjfj")
}
