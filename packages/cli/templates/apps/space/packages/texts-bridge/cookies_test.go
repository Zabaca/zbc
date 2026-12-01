package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPickCookiesByNameAndDomain(t *testing.T) {
	all := []Cookie{
		{"SID", "sid-1", ".google.com"},
		{"HSID", "hsid", ".google.com"},
		{"SSID", "ssid", ".google.com"},
		{"APISID", "apisid", ".google.com"},
		{"SAPISID", "sapisid", ".google.com"},
		{"OSID", "osid-messages", "messages.google.com"},
		{"OSID", "osid-wrong", "mail.google.com"},
		{"SID", "sid-other-site", ".example.com"},
		{"NID", "not-wanted", ".google.com"},
	}
	picked, missing := pickCookies(all, googleCookies)
	if len(missing) != 0 {
		t.Fatalf("missing %v", missing)
	}
	if picked["OSID"] != "osid-messages" || picked["SID"] != "sid-1" {
		t.Fatalf("%v", picked)
	}
	if _, has := picked["NID"]; has {
		t.Fatal("a cookie nobody asked for was kept")
	}
	if _, has := picked["__Secure-1PSIDTS"]; has {
		t.Fatal("an absent optional cookie appeared")
	}
}

func TestPickCookiesNamesWhatIsMissingButNeverValues(t *testing.T) {
	_, missing := pickCookies([]Cookie{{"SID", "sid-secret", ".google.com"}}, googleCookies)
	got := strings.Join(missing, ",")
	if got != "HSID,SSID,APISID,SAPISID,OSID" {
		t.Fatalf("missing: %s", got)
	}
}

func TestPickCookiesIgnoresAnEmptyValue(t *testing.T) {
	_, missing := pickCookies([]Cookie{{"SID", "", ".google.com"}}, []cookieSpec{{"SID", "google.com", true}})
	if len(missing) != 1 {
		t.Fatal("an empty cookie is not a cookie")
	}
}

const sampleCurl = `curl 'https://messages.google.com/web/config' \
  -H 'accept: */*' \
  -H 'cookie: SID=sid-value; HSID=hsid-value; SSID=ssid-value; APISID=apisid-value; SAPISID=sapisid-value; OSID=osid-value; NID=nid-value' \
  -H 'user-agent: Mozilla/5.0 (X11; Linux x86_64)' \
  --compressed`

func TestCookiesFromCurlHeaderForm(t *testing.T) {
	all, err := cookiesFromCurl(sampleCurl)
	if err != nil {
		t.Fatal(err)
	}
	picked, missing := pickCookies(withSpecDomains(all), googleCookies)
	if len(missing) != 0 || picked["SAPISID"] != "sapisid-value" || picked["OSID"] != "osid-value" {
		t.Fatalf("%v %v", picked, missing)
	}
}

func TestCookiesFromCurlDashBAndBashQuoting(t *testing.T) {
	all, err := cookiesFromCurl(`curl $'https://x' -b $'SID=a; HSID=b'`)
	if err != nil || len(all) != 2 || all[1].Value != "b" {
		t.Fatalf("%v %v", all, err)
	}
	all, err = cookiesFromCurl(`curl "https://x" --header "Cookie: SID=a"`)
	if err != nil || len(all) != 1 {
		t.Fatalf("%v %v", all, err)
	}
}

func TestCookiesFromCurlRefusesWhatIsNotACurl(t *testing.T) {
	if _, err := cookiesFromCurl(`{"SID": "x"}`); err == nil {
		t.Fatal("not a curl")
	}
	if _, err := cookiesFromCurl(`curl 'https://x' -H 'accept: */*'`); err == nil {
		t.Fatal("no cookie header")
	}
}

func withSpecDomains(all []Cookie) []Cookie {
	var out []Cookie
	for _, c := range all {
		for _, s := range googleCookies {
			if s.Name == c.Name {
				c.Domain = s.Domain
				out = append(out, c)
			}
		}
	}
	return out
}

func TestFromCurlFileIsDeletedAfterReading(t *testing.T) {
	path := filepath.Join(t.TempDir(), "curl.txt")
	if err := os.WriteFile(path, []byte(sampleCurl), 0o600); err != nil {
		t.Fatal(err)
	}
	picked, err := cookiesFromCurlReader(path, nil, googleCookies)
	if err != nil || picked["SID"] != "sid-value" {
		t.Fatalf("%v %v", picked, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("the cURL file with a Google session in it was left on disk")
	}
}

func TestFromCurlFileIsDeletedEvenWhenItIsNotUsable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "curl.txt")
	if err := os.WriteFile(path, []byte(`curl 'https://x' -H 'cookie: SID=only-this-one-secret'`), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := cookiesFromCurlReader(path, nil, googleCookies)
	if err == nil {
		t.Fatal("an incomplete cURL must be refused")
	}
	if strings.Contains(err.Error(), "only-this-one-secret") {
		t.Fatal("the error quoted a cookie value")
	}
	if !strings.Contains(err.Error(), "HSID") {
		t.Fatalf("it should name the missing cookies: %v", err)
	}
	if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
		t.Fatal("the file was left on disk")
	}
}

func TestFromCurlReadsStandardInputWithNoFile(t *testing.T) {
	picked, err := cookiesFromCurlReader("-", strings.NewReader(sampleCurl), googleCookies)
	if err != nil || picked["HSID"] != "hsid-value" {
		t.Fatalf("%v %v", picked, err)
	}
}
