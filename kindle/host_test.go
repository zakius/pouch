package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/mail"
	"net/url"
	"strings"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

const (
	recipient = "reader.1@kindle.com"
	sender    = "test@example.org"
)

type transport func(*http.Request) (*http.Response, error)

func (fn transport) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }

func response(status int, data string) (*http.Response, error) {
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": {"application/json"}},
		Body:       io.NopCloser(strings.NewReader(data)),
	}, nil
}

func exchange(t *testing.T, h *host, messages ...request) reply {
	t.Helper()
	var in, out bytes.Buffer
	for _, msg := range messages {
		data, err := json.Marshal(msg)
		if err != nil {
			t.Fatal(err)
		}
		binary.Write(&in, binary.LittleEndian, uint32(len(data)))
		in.Write(data)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	got := h.run(ctx, &in, &out)
	if len(messages) == 2 {
		var want bytes.Buffer
		writeMessage(&want, result("ready"))
		if !bytes.Equal(out.Bytes(), want.Bytes()) {
			t.Fatalf("expected a ready frame; got %v, %v", out.Bytes(), got)
		}
	}
	var final bytes.Buffer
	writeMessage(&final, got)
	if bytes.Contains(final.Bytes(), []byte("sensitive")) {
		t.Fatal("leaked credential or provider response to extension")
	}
	return got
}

func fixture(t *testing.T) request {
	var book bytes.Buffer
	zipper := zip.NewWriter(&book)
	for _, name := range []string{"mimetype", "META-INF/container.xml", "OEBPS/content.opf", "OEBPS/chapter.xhtml"} {
		entry, err := zipper.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(entry, epubType)
	}
	if err := zipper.Close(); err != nil {
		t.Fatal(err)
	}
	return request{Type: "send", FileName: "Zażółć gęślą.epub", EPUB: book.Bytes()}
}

func verifyMail(t *testing.T, req *http.Request, file request) {
	t.Helper()
	if req.Method != "POST" || req.Header.Get("Content-Type") != "message/rfc822" ||
		req.Header.Get("Authorization") != "Bearer sensitive-new" {
		t.Fatal("incorrect Gmail upload")
	}
	msg, err := mail.ReadMessage(req.Body)
	if err != nil {
		t.Fatal(err)
	}
	if msg.Header.Get("From") != sender || msg.Header.Get("To") != recipient ||
		msg.Header.Get("Cc") != "" || msg.Header.Get("Bcc") != "" {
		t.Fatal("unexpected recipient or sender")
	}
	kind, params, err := mime.ParseMediaType(msg.Header.Get("Content-Type"))
	if err != nil || kind != "multipart/mixed" {
		t.Fatal("missing MIME envelope")
	}
	reader := multipart.NewReader(msg.Body, params["boundary"])
	if _, err := reader.NextPart(); err != nil {
		t.Fatal(err)
	}
	part, err := reader.NextPart()
	if err != nil || part.FileName() != file.FileName || part.Header.Get("Content-Type") != epubType {
		t.Fatal("missing EPUB attachment")
	}
	attachment, err := io.ReadAll(base64.NewDecoder(base64.StdEncoding, part))
	if err != nil || !bytes.Equal(attachment, file.EPUB) {
		t.Fatal("corrupt attachment")
	}
	if _, err := reader.NextPart(); err != io.EOF {
		t.Fatal("unexpected extra attachment")
	}
}

func TestConnectRefreshSendDisconnect(t *testing.T) {
	var challenge, redirect string
	var saved credentials
	sends := 0
	h := &host{
		credentials: credentials{Client: desktopClient{ID: "test.apps.googleusercontent.com"}},
		save:        func(c credentials) error { saved = c; return nil },
		open: func(address string) error {
			u, err := url.Parse(address)
			if err != nil {
				t.Fatal(err)
			}
			q := u.Query()
			redirect, challenge = q.Get("redirect_uri"), q.Get("code_challenge")
			if u.Host != "accounts.google.com" || !strings.HasPrefix(redirect, "http://127.0.0.1:") ||
				q.Get("code_challenge_method") != "S256" || q.Get("access_type") != "offline" ||
				q.Get("state") == "" || q.Get("scope") != sendScope+" "+emailScope {
				t.Fatal("incorrect consent URL")
			}
			for _, state := range []string{"wrong", q.Get("state")} {
				res, err := http.Get(redirect + "?state=" + state + "&code=test")
				if err != nil {
					t.Fatal(err)
				}
				res.Body.Close()
				if (state == "wrong") != (res.StatusCode == 400) {
					t.Fatal("state check failed")
				}
			}
			return nil
		},
	}
	file := fixture(t)
	h.http = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case h.oauthConfig().Endpoint.TokenURL:
			if r.FormValue("grant_type") == "refresh_token" {
				if r.FormValue("refresh_token") != "sensitive-refresh" {
					t.Fatal("incorrect refresh token")
				}
				return response(200, `{"access_token":"sensitive-new","expires_in":3600}`)
			}
			if r.FormValue("code") != "test" || r.FormValue("redirect_uri") != redirect ||
				oauth2.S256ChallengeFromVerifier(r.FormValue("code_verifier")) != challenge {
				t.Fatal("incorrect authorization code exchange")
			}
			return response(200, `{"access_token":"sensitive-first","refresh_token":"sensitive-refresh","expires_in":1}`)
		case userInfo:
			if r.Header.Get("Authorization") != "Bearer sensitive-first" {
				t.Fatal("incorrect user info request")
			}
			return response(200, `{"email":"test@example.org","verified_email":true}`)
		case gmailSend:
			sends++
			verifyMail(t, r, file)
			return response(200, `{"id":"sensitive-message"}`)
		case revokeURL:
			if saved.Grant != nil || r.PostFormValue("token") != "sensitive-refresh" {
				t.Fatal("expected local removal and token revocation")
			}
			return response(200, "")
		}
		t.Fatal("unexpected request")
		return nil, nil
	})}
	connected := exchange(t, h, request{Type: "connect", Recipient: recipient})
	if connected.Status != "connected" || connected.Sender != sender || saved.Grant.ID != connected.ID || sends != 0 {
		t.Fatal(connected)
	}
	prepare := request{Type: "prepare", ID: connected.ID, Recipient: recipient}
	if got := exchange(t, h, prepare, file); got.Status != "sent" || sends != 1 || saved.Grant.Token.AccessToken != "sensitive-new" {
		t.Fatal(got)
	}
	if got := exchange(t, h, request{Type: "disconnect", ID: connected.ID}); got.Status != "disconnected" {
		t.Fatal(got)
	}
	if got := exchange(t, h, prepare); got.Status != "unpaired" || sends != 1 {
		t.Fatal(got)
	}
}

func pairedHost(fn transport) *host {
	return &host{
		credentials: credentials{Grant: &connection{
			ID: "paired", Sender: sender, Recipient: recipient,
			Token: &oauth2.Token{AccessToken: "token", RefreshToken: "sensitive-refresh"},
		}},
		http: &http.Client{Transport: fn},
		save: func(credentials) error { return nil },
	}
}

func TestRejectInvalidInputsBeforeSending(t *testing.T) {
	h := pairedHost(func(*http.Request) (*http.Response, error) {
		t.Fatal("must not contact Google")
		return nil, nil
	})
	for _, address := range []string{"", "a@invalid.com", "a@kindle.com.bad", "a..b@kindle.com", recipient + "\r\nCc: " + recipient} {
		if got := exchange(t, h, request{Type: "connect", Recipient: address}); got.Status != "invalid" {
			t.Fatal(got)
		}
	}
	if got := exchange(t, h, request{Type: "connect", Recipient: "new@kindle.com"}); got.Status != "paired" || h.Grant.Recipient != recipient {
		t.Fatal("overwrote a different profile's connection")
	}
	if got := exchange(t, h, request{Type: "prepare", ID: "wrong"}); got.Status != "unpaired" {
		t.Fatal(got)
	}
	prepare := request{Type: "prepare", ID: "paired", Recipient: "other@kindle.com"}
	if got := exchange(t, h, prepare); got.Status != "invalid" {
		t.Fatal(got)
	}
	prepare.Recipient = recipient
	file := fixture(t)
	for _, invalid := range []request{
		{Type: "send", FileName: "a\r\nBcc: other.epub", EPUB: file.EPUB},
		{Type: "send", FileName: "other.exe", EPUB: file.EPUB},
		{Type: "send", FileName: file.FileName, EPUB: []byte("not an EPUB")},
	} {
		if got := exchange(t, h, prepare, invalid); got.Status != "invalid" {
			t.Fatal(got)
		}
	}
	if h.deliver(t.Context(), request{EPUB: make([]byte, maxEPUB+1)}) != "size" {
		t.Fatal("oversized attachment")
	}
	if _, err := readMessage(bytes.NewReader([]byte{255, 255, 255, 255}), 4096); err == nil {
		t.Fatal("unbounded frame")
	}
}

func TestNeverRetryAnUpload(t *testing.T) {
	for status, want := range map[int]string{0: "unknown", 401: "auth", 403: "rejected", 413: "size", 429: "quota", 503: "unknown"} {
		calls := 0
		h := pairedHost(func(r *http.Request) (*http.Response, error) {
			calls++
			if status == 0 {
				return nil, errors.New("sensitive URL")
			}
			return response(status, "sensitive provider message")
		})
		got := exchange(t, h, request{Type: "prepare", ID: "paired", Recipient: recipient}, fixture(t))
		if got.Status != want || calls != 1 {
			t.Fatalf("%d: %v, %d calls", status, got, calls)
		}
	}
}

func TestRefreshRejectedAndOfflineDisconnect(t *testing.T) {
	h := pairedHost(func(*http.Request) (*http.Response, error) {
		return response(400, `{"error":"invalid_grant","error_description":"sensitive"}`)
	})
	h.Grant.Token.Expiry = time.Now().Add(-time.Hour)
	if got := exchange(t, h, request{Type: "prepare", ID: "paired", Recipient: recipient}); got.Status != "auth" {
		t.Fatal(got)
	}
	if got := exchange(t, h, request{Type: "disconnect", ID: "paired"}); got.Status != "localOnly" || h.Grant != nil {
		t.Fatal(got)
	}
}

func TestIncompleteAuthorizationNeverPairsOrSends(t *testing.T) {
	for _, scenario := range []string{"cancelled", "missing scope", "no refresh token", "unverified sender", "offline"} {
		t.Run(scenario, func(t *testing.T) {
			h := pairedHost(func(r *http.Request) (*http.Response, error) {
				switch r.URL.String() {
				case "https://oauth2.googleapis.com/token":
					switch scenario {
					case "missing scope":
						return response(200, `{"access_token":"sensitive","refresh_token":"sensitive","scope":"email"}`)
					case "no refresh token":
						return response(200, `{"access_token":"sensitive"}`)
					case "offline":
						return nil, errors.New("offline")
					case "unverified sender":
						return response(200, `{"access_token":"sensitive","refresh_token":"sensitive"}`)
					}
				case userInfo:
					if scenario == "unverified sender" {
						return response(200, `{"email":"test@example.org","verified_email":false}`)
					}
				}
				t.Fatal("unexpected request")
				return nil, nil
			})
			h.Grant = nil
			h.save = func(credentials) error { t.Fatal("unexpected credential write"); return nil }
			h.open = func(address string) error {
				u, err := url.Parse(address)
				if err != nil {
					return err
				}
				q := u.Query()
				answer := "&code=fake"
				if scenario == "cancelled" {
					answer = "&error=access_denied"
				}
				res, err := http.Get(q.Get("redirect_uri") + "?state=" + q.Get("state") + answer)
				if err == nil {
					res.Body.Close()
				}
				return err
			}
			want := "auth"
			if scenario == "cancelled" {
				want = "cancelled"
			} else if scenario == "offline" {
				want = "network"
			}
			if got := exchange(t, h, request{Type: "connect", Recipient: recipient}); got != result(want) || h.Grant != nil {
				t.Fatal(got)
			}
		})
	}
}

func TestOnlyDesktopClientsAndFixedEndpoints(t *testing.T) {
	if _, err := readClient([]byte(`{"web":{"client_id":"test.apps.googleusercontent.com"}}`)); err == nil {
		t.Fatal("web client")
	}
	for _, secret := range []string{"", "optional"} {
		client, err := readClient([]byte(`{"installed":{"client_id":"test.apps.googleusercontent.com","client_secret":"` + secret + `","token_uri":"https://example.org"}}`))
		h := &host{credentials: credentials{Client: client}}
		if err != nil || client.Secret != secret || h.oauthConfig().Endpoint.TokenURL != "https://oauth2.googleapis.com/token" {
			t.Fatal("invalid desktop config")
		}
	}
}
