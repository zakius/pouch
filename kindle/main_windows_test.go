package main

import (
	"bytes"
	"crypto/rand"
	"testing"

	"golang.org/x/oauth2"
	"golang.org/x/sys/windows/registry"
)

func TestProtectedCredentialsRoundTrip(t *testing.T) {
	// Never touch the installed helper's key, even when testing on a paired machine.
	path := `Software\PouchKindleTest-` + rand.Text()
	key, exists, err := registry.CreateKey(registry.CURRENT_USER, path, registry.READ|registry.WRITE)
	if err != nil || exists {
		t.Fatal("cannot create test key", err)
	}
	defer registry.DeleteKey(registry.CURRENT_USER, path)
	defer key.Close()
	sample := credentials{
		Client: desktopClient{ID: "test.apps.googleusercontent.com", Secret: "fake-client-secret"},
		Grant:  &connection{ID: "paired", Sender: sender, Recipient: recipient, Token: &oauth2.Token{RefreshToken: "fake-refresh-token"}},
	}
	if err := store(key, sample); err != nil {
		t.Fatal(err)
	}
	data, _, err := key.GetBinaryValue(keyData)
	if err != nil || bytes.Contains(data, []byte(sample.Client.Secret)) || bytes.Contains(data, []byte(sample.Grant.Token.RefreshToken)) {
		t.Fatal("expected encrypted credentials", err)
	}
	got, err := load(key)
	if err != nil || got.Client != sample.Client || got.Grant == nil || got.Grant.Token.RefreshToken != sample.Grant.Token.RefreshToken {
		t.Fatal("could not restore credentials", err)
	}
}
