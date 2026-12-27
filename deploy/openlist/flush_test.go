// SPDX-License-Identifier: AGPL-3.0-or-later
package common

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPaperBridgeEarlyHeaders(t *testing.T) {
	recorder := httptest.NewRecorder()
	w := &WrittenResponseWriter{ResponseWriter: recorder}
	w.Header().Set("Content-Length", "123")
	w.WriteHeader(http.StatusOK)
	paperBridgeFlush(w)
	if !w.IsWritten() || !recorder.Flushed || recorder.Body.Len() != 0 || recorder.Code != 200 {
		t.Fatal("header handoff")
	}
	if recorder.Result().Header.Get("Content-Length") != "123" {
		t.Fatal("length lost")
	}
}
func TestPaperBridgeNoFlushSupport(t *testing.T) {
	recorder := httptest.NewRecorder()
	w := &WrittenResponseWriter{ResponseWriter: struct{ http.ResponseWriter }{recorder}}
	paperBridgeFlush(w)
	if recorder.Flushed || w.IsWritten() {
		t.Fatal("false delivery")
	}
}
