package campus

import (
	"bytes"
	"context"
	"mime/multipart"
	"net/http"
)

func (client *Client) UploadResearchJournal(ctx context.Context, scope, filename string, data []byte) ([]byte, error) {
	return client.uploadResearchFile(ctx, scope, filename, data, "xszjcxlb", "V_XSZJ_LB", "FJ")
}

func (client *Client) UploadResearchSummary(ctx context.Context, scope, filename string, data []byte) ([]byte, error) {
	return client.uploadResearchFile(ctx, scope, filename, data, "yqrktcxlb", "V_YQRKT_LB", "XXZJFJ")
}

// The two EMAP controls authorize attachments against different forms.
func (client *Client) uploadResearchFile(ctx context.Context, scope, filename string, data []byte, action, model, field string) ([]byte, error) {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	if !client.loggedIn {
		return nil, &Error{Code: "AUTH_REQUIRED", Message: "请先恢复教务登录"}
	}
	endpoint := "https://jwxt.neu.edu.cn/jwapp/sys/emapcomponent/file/uploadTempFileAsAttachment.do"
	if client.mode == "webvpn" {
		converted, err := WebVPNURL(endpoint)
		if err != nil {
			return nil, err
		}
		endpoint = converted
	}
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	fields := map[string]string{
		"scope": scope, "fileToken": scope + "1", "size": "0", "type": "", "storeId": "file", "isSingle": "0", "fileName": "",
		"authAppName": "jwcommon", "authBeanName": "JwCommonUploadFileAuth", "saveAppName": "jwcommon", "saveBeanName": "JwCommonUploadFileAuth",
		"app": "jwcommon", "customer": "JwCommonUploadFileAuth", "uploadAppName": "kyxlneu", "hash": "kyxl",
		"emap-url": "kyxl/" + action + ".do", "emap-name": action, "emap-app-name": "kyxlneu", "emap-model-name": model, "data-name": field,
	}
	for key, value := range fields {
		if err := writer.WriteField(key, value); err != nil {
			return nil, err
		}
	}
	part, err := writer.CreateFormFile("files[]", filename)
	if err != nil {
		return nil, err
	}
	if _, err = part.Write(data); err != nil {
		return nil, err
	}
	if err = writer.Close(); err != nil {
		return nil, err
	}
	if err = client.waitAcademicRequest(ctx); err != nil {
		return nil, err
	}
	payload, final, err := client.sendBody(ctx, http.MethodPost, endpoint, &buf, writer.FormDataContentType(), "")
	if loginDestination(final) || expiredAcademicResponse(payload) {
		client.setStatus(false, client.mode)
		return nil, &Error{Code: "AUTH_EXPIRED", Message: "教务登录已过期，上传中止"}
	}
	return payload, err
}
