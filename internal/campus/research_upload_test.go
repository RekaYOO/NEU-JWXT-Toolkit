package campus

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestJournalUploadFormAndNoReplay(t *testing.T) {
	for _, mode := range []string{"direct", "webvpn"} {
		for _, form := range []struct{ action, field, model, filename string }{
			{"xszjcxlb", "FJ", "V_XSZJ_LB", "科研训练记录表-第01周.docx"},
			{"yqrktcxlb", "XXZJFJ", "V_YQRKT_LB", "科研训练学习总结.docx"},
		} {
			t.Run(mode+"/"+form.field, func(t *testing.T) {
				client, _ := NewClient("student")
				client.setStatus(true, mode)
				attempts := 0
				upload := client.UploadResearchJournal
				if form.field == "XXZJFJ" {
					upload = client.UploadResearchSummary
				}
				client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
					attempts++
					if attempts != 1 || r.Method != "POST" || !academicURL(r.URL) || (r.URL.Hostname() == vpnHost) != (mode == "webvpn") || !strings.HasSuffix(r.URL.Path, "/emapcomponent/file/uploadTempFileAsAttachment.do") {
						t.Fatal("unexpected upload request")
					}
					ref, err := url.Parse(r.Referer())
					if err != nil || ref.Host != r.URL.Host || !strings.HasSuffix(ref.Path, "/kyxlneu/*default/index.do") {
						t.Fatal("unexpected referer", r.Referer())
					}
					if err := r.ParseMultipartForm(1 << 20); err != nil {
						t.Fatal(err)
					}
					for key, want := range map[string]string{"scope": "scope", "fileToken": "scope1", "authBeanName": "JwCommonUploadFileAuth", "uploadAppName": "kyxlneu", "emap-name": form.action, "data-name": form.field, "emap-model-name": form.model, "emap-url": "kyxl/" + form.action + ".do"} {
						if r.FormValue(key) != want {
							t.Fatal(key)
						}
					}
					f, header, err := r.FormFile("files[]")
					if err != nil {
						t.Fatal(err)
					}
					defer f.Close()
					contents, err := io.ReadAll(f)
					if header.Filename != form.filename || err != nil || string(contents) != "test document" {
						t.Fatal("attachment mismatch")
					}
					response := mockResponse(r, http.StatusTemporaryRedirect, "")
					response.Header.Set("Location", r.URL.String())
					return response, nil
				})
				_, err := upload(context.Background(), "scope", form.filename, []byte("test document"))
				if err == nil || attempts != 1 {
					t.Fatal("upload redirect replayed")
				}
			})
		}
	}
}
