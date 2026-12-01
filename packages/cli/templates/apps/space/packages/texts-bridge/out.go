package main

import (
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
)

// Out is the only way anything is printed. Every secret the program holds is registered
// with Protect as soon as it exists, and every line that goes out has those values
// replaced, so an error from a library that quotes one cannot reach the terminal.
type Out struct {
	wmu     sync.Mutex // one line at a time, whichever goroutine prints it
	mu      sync.Mutex
	stdout  io.Writer
	stderr  io.Writer
	secrets []string
}

func NewOut(stdout, stderr io.Writer) *Out { return &Out{stdout: stdout, stderr: stderr} }

const minSecretLen = 8

// Protect registers a value to be hidden in everything printed from now on.
func (o *Out) Protect(values ...string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, v := range values {
		if len(v) >= minSecretLen {
			o.secrets = append(o.secrets, v)
		}
	}
	// longest first, so a value that contains another is hidden whole
	sort.Slice(o.secrets, func(i, j int) bool { return len(o.secrets[i]) > len(o.secrets[j]) })
}

// ProtectJSON registers every string inside a JSON document (the stored session) that is
// long enough to be a secret, and the document itself.
func (o *Out) ProtectJSON(doc []byte) {
	o.Protect(string(doc))
	var v any
	if json.Unmarshal(doc, &v) != nil {
		return
	}
	var walk func(any)
	walk = func(x any) {
		switch t := x.(type) {
		case string:
			o.Protect(t)
		case map[string]any:
			for _, e := range t {
				walk(e)
			}
		case []any:
			for _, e := range t {
				walk(e)
			}
		}
	}
	walk(v)
}

func (o *Out) clean(s string) string {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, secret := range o.secrets {
		s = strings.ReplaceAll(s, secret, "[hidden]")
	}
	return s
}

func (o *Out) Printf(format string, args ...any) {
	o.write(o.stdout, o.clean(fmt.Sprintf(format, args...)))
}

func (o *Out) Errorf(format string, args ...any) {
	o.write(o.stderr, o.clean(fmt.Sprintf(format, args...)))
}

// write puts one finished line out. The bridge prints from several goroutines.
func (o *Out) write(w io.Writer, s string) {
	o.wmu.Lock()
	defer o.wmu.Unlock()
	fmt.Fprint(w, s)
}

// Say returns an error's words with the secrets hidden, for a line that quotes one.
func (o *Out) Say(err error) string { return o.clean(err.Error()) }
