// Pouch Kindle is a single-operation native messaging host. Only the Windows
// entry point can read the credentials; the browser never receives a token.
package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

const (
	hostName = "com.mbiniek.pouch.kindle"
	origin   = "chrome-extension://hekmnhcdhmakfhnjhklpopfbaecdhkga/"
	maxEPUB  = 25_000_000
)

var kindleAddress = regexp.MustCompile(`^[a-zA-Z0-9_+-]+(\.[a-zA-Z0-9_+-]+)*@kindle\.com$`)

type desktopClient struct {
	ID     string `json:"client_id"`
	Secret string `json:"client_secret,omitempty"`
}

func readClient(data []byte) (desktopClient, error) {
	var config struct {
		Installed desktopClient `json:"installed"`
	}
	if json.Unmarshal(data, &config) != nil ||
		!regexp.MustCompile(`^[a-zA-Z0-9-]+\.apps\.googleusercontent\.com$`).MatchString(config.Installed.ID) {
		return desktopClient{}, errors.New("expected a Google OAuth Desktop app JSON file")
	}
	return config.Installed, nil
}

type connection struct {
	ID, Recipient, Sender string
	Token                 *oauth2.Token
}

type credentials struct {
	Client desktopClient
	Grant  *connection
}

type host struct {
	credentials
	save func(credentials) error
	open func(string) error
	http *http.Client
}

type request struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Recipient string `json:"recipient"`
	FileName  string `json:"fileName"`
	EPUB      []byte `json:"epub"`
}

type reply struct {
	Status string `json:"status"`
	ID     string `json:"id,omitempty"`
	Sender string `json:"sender,omitempty"`
}

func result(status string) reply {
	return reply{Status: status}
}

func readMessage(in io.Reader, limit uint32) (request, error) {
	var length uint32
	if err := binary.Read(in, binary.LittleEndian, &length); err != nil || length == 0 || length > limit {
		return request{}, errors.New("invalid frame size")
	}
	data := make([]byte, length)
	if _, err := io.ReadFull(in, data); err != nil {
		return request{}, err
	}
	var msg request
	err := json.Unmarshal(data, &msg)
	return msg, err
}

func writeMessage(out io.Writer, msg reply) error {
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	if err := binary.Write(out, binary.LittleEndian, uint32(len(data))); err != nil {
		return err
	}
	_, err = out.Write(data)
	return err
}

func (h *host) run(ctx context.Context, in io.Reader, out io.Writer) reply {
	msg, err := readMessage(in, 4096)
	if err != nil {
		return result("invalid")
	}
	ctx = context.WithValue(ctx, oauth2.HTTPClient, h.http)
	if msg.Type == "connect" {
		if !kindleAddress.MatchString(msg.Recipient) || len(msg.Recipient) > 64+len("@kindle.com") {
			return result("invalid")
		}
		if h.Grant != nil {
			return result("paired")
		}
		// Leave time for the native response after the three-minute consent window.
		ctx, cancel := context.WithTimeout(ctx, 230*time.Second)
		defer cancel()
		token, sender, status := h.authorize(ctx)
		if status != "" {
			return result(status)
		}
		h.Grant = &connection{rand.Text(), msg.Recipient, sender, token}
		if h.save(h.credentials) != nil {
			h.Grant = nil
			h.revoke(token.RefreshToken)
			return result("storage")
		}
		return reply{Status: "connected", ID: h.Grant.ID, Sender: sender}
	}
	grant := h.Grant
	if grant == nil || msg.ID == "" || msg.ID != grant.ID {
		return result("unpaired")
	}
	if grant.Token == nil || grant.Token.RefreshToken == "" {
		return result("storage")
	}
	if msg.Type == "disconnect" {
		h.Grant = nil
		if h.save(h.credentials) != nil {
			return result("storage")
		}
		if !h.revoke(grant.Token.RefreshToken) {
			return result("localOnly")
		}
		return result("disconnected")
	}
	if msg.Type != "prepare" || msg.Recipient != grant.Recipient || !kindleAddress.MatchString(grant.Recipient) {
		return result("invalid")
	}
	config := h.oauthConfig()
	token, err := config.TokenSource(ctx, grant.Token).Token()
	if err != nil {
		return result(authFailure(err))
	}
	if token != grant.Token {
		grant.Token = token
		if h.save(h.credentials) != nil {
			return result("storage")
		}
	}
	// After a potentially slow refresh, let the worker recheck account
	// ownership before disclosing the EPUB or committing to a send.
	if writeMessage(out, result("ready")) != nil {
		return result("invalid")
	}
	file, err := readMessage(in, (maxEPUB+2)/3*4+4096)
	if err != nil || file.Type != "send" {
		return result("invalid")
	}
	return result(h.deliver(ctx, file))
}

func validSender(s string) bool {
	return len(s) <= 254 && strings.Count(s, "@") == 1 &&
		regexp.MustCompile(`^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+$`).MatchString(s)
}
