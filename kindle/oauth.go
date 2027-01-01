package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

const (
	sendScope  = "https://www.googleapis.com/auth/gmail.send"
	emailScope = "https://www.googleapis.com/auth/userinfo.email"
	userInfo   = "https://www.googleapis.com/oauth2/v2/userinfo?fields=email,verified_email"
	revokeURL  = "https://oauth2.googleapis.com/revoke"
)

func (h *host) oauthConfig() *oauth2.Config {
	return &oauth2.Config{
		ClientID:     h.Client.ID,
		ClientSecret: h.Client.Secret,
		Scopes:       []string{sendScope, emailScope},
		Endpoint: oauth2.Endpoint{
			AuthURL:   "https://accounts.google.com/o/oauth2/v2/auth",
			TokenURL:  "https://oauth2.googleapis.com/token",
			AuthStyle: oauth2.AuthStyleInParams,
		},
	}
}

func authFailure(err error) string {
	var failure *oauth2.RetrieveError
	if errors.As(err, &failure) && failure.Response.StatusCode < 500 {
		return "auth"
	}
	return "network"
}

func (h *host) authorize(ctx context.Context) (*oauth2.Token, string, string) {
	config := h.oauthConfig()
	verifier := oauth2.GenerateVerifier()
	code, err := h.browserLogin(ctx, config, verifier)
	if err != nil || code == "" {
		return nil, "", "cancelled"
	}
	token, err := config.Exchange(ctx, code, oauth2.VerifierOption(verifier))
	if err != nil {
		return nil, "", authFailure(err)
	}
	scopes, _ := token.Extra("scope").(string)
	if token.RefreshToken == "" || (scopes != "" && !slices.Contains(strings.Fields(scopes), sendScope)) {
		return nil, "", "auth"
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, userInfo, nil)
	token.SetAuthHeader(req)
	res, err := h.http.Do(req)
	if err != nil {
		return nil, "", "network"
	}
	defer res.Body.Close()
	var info struct {
		Email    string `json:"email"`
		Verified bool   `json:"verified_email"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&info) != nil ||
		!info.Verified || !validSender(info.Email) {
		return nil, "", "auth"
	}
	return token, info.Email, ""
}

func (h *host) browserLogin(ctx context.Context, config *oauth2.Config, verifier string) (string, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	address := listener.Addr().String()
	config.RedirectURL = "http://" + address + "/"
	state := rand.Text()
	codes := make(chan string, 1)
	server := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      5 * time.Second,
		MaxHeaderBytes:    16384,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			q := r.URL.Query()
			if r.Method != http.MethodGet || r.Host != address || r.URL.Path != "/" ||
				q.Get("state") != state || (q.Get("code") == "" && q.Get("error") == "") {
				http.Error(w, "Invalid callback", http.StatusBadRequest)
				return
			}
			code := q.Get("code")
			if q.Get("error") != "" {
				code = ""
			}
			io.WriteString(w, "Return to Pouch Settings to check the connection. You can close this tab.")
			select {
			case codes <- code:
			default:
			}
		}),
	}
	go server.Serve(listener)
	defer server.Close()
	authURL := config.AuthCodeURL(state, oauth2.AccessTypeOffline, oauth2.S256ChallengeOption(verifier),
		oauth2.SetAuthURLParam("prompt", "select_account consent"))
	if err := h.open(authURL); err != nil {
		return "", err
	}
	select {
	case code := <-codes:
		shutdown, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		server.Shutdown(shutdown)
		return code, nil
	case <-ctx.Done():
		return "", ctx.Err()
	case <-time.After(3 * time.Minute):
		return "", errors.New("sign-in timed out")
	}
}

func (h *host) revoke(token string) bool {
	res, err := h.http.PostForm(revokeURL, url.Values{"token": {token}})
	if err != nil {
		return false
	}
	defer res.Body.Close()
	return res.StatusCode == http.StatusOK
}
