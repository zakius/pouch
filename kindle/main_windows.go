package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	hostKey = `Software\Google\Chrome\NativeMessagingHosts\` + hostName
	keyData = "ProtectedCredentials"
)

func dpapi(data []byte, encrypt bool) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("empty credentials")
	}
	input := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var output windows.DataBlob
	var err error
	if encrypt {
		err = windows.CryptProtectData(&input, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &output)
	} else {
		err = windows.CryptUnprotectData(&input, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &output)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(output.Data)))
	return bytes.Clone(unsafe.Slice(output.Data, output.Size)), nil
}

func store(key registry.Key, creds credentials) error {
	data, err := json.Marshal(creds)
	if err != nil {
		return err
	}
	encrypted, err := dpapi(data, true)
	if err != nil {
		return err
	}
	return key.SetBinaryValue(keyData, encrypted)
}

func load(key registry.Key) (credentials, error) {
	data, _, err := key.GetBinaryValue(keyData)
	if err != nil {
		return credentials{}, err
	}
	plain, err := dpapi(data, false)
	if err != nil {
		return credentials{}, err
	}
	var creds credentials
	err = json.Unmarshal(plain, &creds)
	return creds, err
}

func install(dir, clientFile string) error {
	data, err := os.ReadFile(clientFile)
	if err != nil {
		return err
	}
	client, err := readClient(data)
	if err != nil {
		return err
	}
	key, exists, err := registry.CreateKey(registry.CURRENT_USER, hostKey, registry.READ|registry.WRITE)
	if err != nil {
		return err
	}
	defer key.Close()
	creds := credentials{Client: client}
	if exists {
		previous, err := load(key)
		if err != nil && !errors.Is(err, registry.ErrNotExist) {
			return errors.New("cannot read existing credentials; revoke Pouch in Google and uninstall the helper before reinstalling")
		}
		if previous.Grant != nil {
			if previous.Client.ID != client.ID {
				return errors.New("disconnect Gmail in Pouch before replacing the OAuth client")
			}
			creds.Grant = previous.Grant
		}
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	source, err := os.Executable()
	if err != nil {
		return err
	}
	exe := filepath.Join(dir, "PouchKindle.exe")
	if !strings.EqualFold(source, exe) {
		binary, err := os.ReadFile(source)
		if err != nil {
			return err
		}
		if err := os.WriteFile(exe, binary, 0700); err != nil {
			return err
		}
	}
	manifest, err := json.Marshal(map[string]any{
		"name": hostName, "description": "Pouch Kindle", "path": exe,
		"type": "stdio", "allowed_origins": []string{origin},
	})
	if err != nil {
		return err
	}
	path := filepath.Join(dir, hostName+".json")
	if err := os.WriteFile(path, manifest, 0600); err != nil {
		return err
	}
	if err := store(key, creds); err != nil {
		return err
	}
	return key.SetStringValue("", path)
}

func setup(args []string) error {
	base, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil {
		return err
	}
	dir := filepath.Join(base, "PouchKindle")
	switch {
	case len(args) == 2 && args[0] == "install":
		if err := install(dir, args[1]); err != nil {
			return err
		}
		fmt.Println("Installed. Open Pouch Settings in Opera to connect Gmail.")
	case len(args) == 1 && args[0] == "uninstall":
		if err := registry.DeleteKey(registry.CURRENT_USER, hostKey); err != nil && !errors.Is(err, registry.ErrNotExist) {
			return err
		}
		for _, name := range []string{hostName + ".json", "PouchKindle.exe"} {
			if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
		fmt.Println("Removed local access. If still connected, revoke Pouch in your Google Account.")
	default:
		return errors.New(`usage: PouchKindle.exe install "path\to\client.json" | uninstall`)
	}
	return nil
}

func openBrowser(address string) error {
	target, err := windows.UTF16PtrFromString(address)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, nil, target, nil, nil, windows.SW_SHOWNORMAL)
}

func serve() reply {
	key, err := registry.OpenKey(registry.CURRENT_USER, hostKey, registry.READ|registry.WRITE)
	if err != nil {
		return result("storage")
	}
	defer key.Close()
	creds, err := load(key)
	if err != nil {
		return result("storage")
	}
	h := host{
		credentials: creds,
		save:        func(c credentials) error { return store(key, c) },
		open:        openBrowser,
		http: &http.Client{
			Timeout:       60 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
	return h.run(context.Background(), os.Stdin, os.Stdout)
}

func main() {
	native := len(os.Args) > 1 && os.Args[1] == origin
	name, _ := windows.UTF16PtrFromString(`Local\` + hostName)
	lock, err := windows.CreateMutex(nil, false, name)
	if err != nil {
		if native {
			writeMessage(os.Stdout, result("busy"))
		} else {
			fmt.Fprintln(os.Stderr, "Pouch Kindle is busy. Try again later.")
		}
		os.Exit(1)
	}
	if native {
		response := serve()
		// The extension can immediately open a new port to discard an unused grant.
		windows.CloseHandle(lock)
		writeMessage(os.Stdout, response)
		return
	}
	defer windows.CloseHandle(lock)
	if err := setup(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
