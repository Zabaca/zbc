package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

// cookieSpec names a cookie the library needs. These are the ones upstream's login asks
// for (mautrix-gmessages pkg/connector/login.go, loginStepCookies): five on .google.com,
// OSID on messages.google.com, and __Secure-1PSIDTS when Google sets it.
type cookieSpec struct {
	Name     string
	Domain   string
	Required bool
}

var googleCookies = []cookieSpec{
	{"SID", "google.com", true},
	{"HSID", "google.com", true},
	{"SSID", "google.com", true},
	{"APISID", "google.com", true},
	{"SAPISID", "google.com", true},
	{"OSID", "messages.google.com", true},
	{"__Secure-1PSIDTS", "google.com", false},
}

func domainMatches(cookieDomain, want string) bool {
	d := strings.TrimPrefix(strings.ToLower(cookieDomain), ".")
	return d == want || strings.HasSuffix(d, "."+want)
}

// pickCookies keeps the cookies the library needs, by name and domain. missing lists the
// names of required ones not found (names only, never values).
func pickCookies(all []Cookie, specs []cookieSpec) (picked map[string]string, missing []string) {
	picked = map[string]string{}
	for _, spec := range specs {
		best := ""
		found := false
		for _, c := range all {
			if c.Name != spec.Name || !domainMatches(c.Domain, spec.Domain) {
				continue
			}
			// the exact domain beats a parent or child of it
			if !found || strings.TrimPrefix(c.Domain, ".") == spec.Domain {
				best, found = c.Value, true
			}
		}
		if found && best != "" {
			picked[spec.Name] = best
		} else if spec.Required {
			missing = append(missing, spec.Name)
		}
	}
	return picked, missing
}

// ---- the manual path: a "copy as cURL" of the /web/config request ----

// shellWords splits a command line the way bash would for what browsers write: single
// quotes, double quotes, $'...' strings and backslash-newline continuations.
func shellWords(src string) []string {
	src = strings.ReplaceAll(src, "\\\r\n", " ")
	src = strings.ReplaceAll(src, "\\\n", " ")
	var words []string
	var cur strings.Builder
	in := false
	rs := []rune(src)
	for i := 0; i < len(rs); i++ {
		r := rs[i]
		switch {
		case r == '\'':
			in = true
			i++
			for ; i < len(rs) && rs[i] != '\''; i++ {
				cur.WriteRune(rs[i])
			}
		case r == '$' && i+1 < len(rs) && rs[i+1] == '\'':
			in = true
			i += 2
			for ; i < len(rs) && rs[i] != '\''; i++ {
				if rs[i] == '\\' && i+1 < len(rs) {
					i++
					switch rs[i] {
					case 'n':
						cur.WriteRune('\n')
					case 't':
						cur.WriteRune('\t')
					default:
						cur.WriteRune(rs[i])
					}
					continue
				}
				cur.WriteRune(rs[i])
			}
		case r == '"':
			in = true
			i++
			for ; i < len(rs) && rs[i] != '"'; i++ {
				if rs[i] == '\\' && i+1 < len(rs) {
					i++
				}
				cur.WriteRune(rs[i])
			}
		case r == ' ' || r == '\t' || r == '\n' || r == '\r':
			if in || cur.Len() > 0 {
				words = append(words, cur.String())
				cur.Reset()
				in = false
			}
		case r == '\\' && i+1 < len(rs):
			i++
			cur.WriteRune(rs[i])
		default:
			cur.WriteRune(r)
		}
	}
	if in || cur.Len() > 0 {
		words = append(words, cur.String())
	}
	return words
}

// cookiesFromCurl reads the cookie header out of a cURL command: `-H 'cookie: a=b; c=d'`,
// `-b 'a=b; c=d'` or `--cookie ...`. Which cookies are kept is decided by name alone: a
// cURL does not say which domain a cookie belongs to.
func cookiesFromCurl(src string) ([]Cookie, error) {
	words := shellWords(src)
	if len(words) == 0 || !strings.HasPrefix(strings.TrimSpace(words[0]), "curl") {
		return nil, errors.New("that does not look like a cURL command (it should start with curl)")
	}
	var header string
	for i, w := range words {
		next := ""
		if i+1 < len(words) {
			next = words[i+1]
		}
		switch {
		case (w == "-H" || w == "--header") && strings.HasPrefix(strings.ToLower(strings.TrimSpace(next)), "cookie:"):
			header = strings.TrimSpace(next[strings.Index(next, ":")+1:])
		case w == "-b" || w == "--cookie":
			header = next
		}
	}
	if header == "" {
		return nil, errors.New("the cURL has no cookie header; copy the /web/config request after signing in")
	}
	var out []Cookie
	for _, part := range strings.Split(header, ";") {
		name, value, ok := strings.Cut(strings.TrimSpace(part), "=")
		if ok && name != "" {
			out = append(out, Cookie{Name: name, Value: value})
		}
	}
	return out, nil
}

// notACurlError says a --from-curl path names a file whose text does not start with curl.
// Such a file is left exactly as it was (a mistyped path must never zero a plain file).
type notACurlError struct{ Path string }

func (e notACurlError) Error() string {
	return fmt.Sprintf("%s does not start with curl, so it is not a cURL file: left alone, not read and not deleted", e.Path)
}

// readCurlFile reads the --from-curl file into memory and then blanks and deletes it, at
// once: main calls this before anything else can return, so the file never outlives the
// start of the run, whatever the run goes on to do. Only a file whose text starts with
// curl is blanked and deleted; any other file is left alone (a notACurlError).
func readCurlFile(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("could not read the cURL file: %w", err)
	}
	if !bytes.HasPrefix(bytes.TrimSpace(data), []byte("curl")) {
		return nil, notACurlError{Path: path}
	}
	shred(path)
	return data, nil
}

// cookiesFromCurlReader reads a cURL from a file (shredded as it is read) or standard input
// ("-") and returns the cookies the library needs.
func cookiesFromCurlReader(path string, stdin io.Reader, specs []cookieSpec) (map[string]string, error) {
	var data []byte
	var err error
	if path == "-" {
		data, err = io.ReadAll(stdin)
		if err != nil {
			return nil, fmt.Errorf("could not read the cURL: %w", err)
		}
	} else if data, err = readCurlFile(path); err != nil {
		return nil, err
	}
	return cookiesFromCurlData(data, specs)
}

// cookiesFromCurlData keeps the cookies the library needs out of a cURL's text.
func cookiesFromCurlData(data []byte, specs []cookieSpec) (map[string]string, error) {
	all, err := cookiesFromCurl(string(data))
	if err != nil {
		return nil, err
	}
	// by name alone: give every cookie a domain that matches its spec
	var withDomain []Cookie
	for _, c := range all {
		for _, spec := range specs {
			if c.Name == spec.Name {
				c.Domain = spec.Domain
				withDomain = append(withDomain, c)
			}
		}
	}
	picked, missing := pickCookies(withDomain, specs)
	if len(missing) > 0 {
		return nil, fmt.Errorf("the cURL is missing these cookies: %s", strings.Join(missing, ", "))
	}
	return picked, nil
}

// shred overwrites a file with zeros and removes it. Best effort: the point is that the
// file is gone, not that the disk block is wiped.
func shred(path string) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return // never remove a folder or anything that is not a plain file
	}
	_ = os.WriteFile(path, bytes.Repeat([]byte{0}, int(info.Size())), 0o600)
	_ = os.Remove(path)
}
