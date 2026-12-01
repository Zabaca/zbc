package main

// anon.go makes fixtures out of the library's own objects: every word, name, number and
// id in them is replaced by an invented one, the rest (kinds, statuses, flags, sizes,
// shapes) is kept, so the bridge's tests can decode what the phone really sent without
// anything of the owner's being in the repo.
//
// It works on protobuf reflection, not on a list of the fields we know, and it is
// default-deny: every string and bytes field is replaced unless it is on the short list of
// fields that name no one (the mime type), every unknown field is dropped, every large
// number that is not a timestamp is replaced, and what no rule names is told by the shape
// of its value (a phone number stays a phone number, a short code stays a short code, an
// alphanumeric sender stays alphanumeric) and reported by field name, never by value.
//
// The invented values come from a public, deterministic generator (stream and the fake*At
// functions), so a test can tell a value the generator made from one that is real: see
// isFake in anon_test.go. A made value that equals a real one is skipped and the next taken.

import (
	"crypto/sha256"
	"fmt"
	"math"
	"net/mail"
	"sort"
	"strings"
	"unicode"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// ---- the public generator ----

// stream is n bytes from a label and a counter: the same inputs always give the same bytes.
func stream(label string, counter, n int) []byte {
	var out []byte
	for block := 0; len(out) < n; block++ {
		h := sha256.Sum256([]byte(fmt.Sprintf("messages-bridge fixture|%s|%d|%d", label, counter, block)))
		out = append(out, h[:]...)
	}
	return out[:n]
}

// shapeOf maps a value to its character classes: d digit, U upper, l lower (any other
// letter too), anything else as itself.
func shapeOf(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case unicode.IsDigit(r):
			b.WriteByte('d')
		case unicode.IsUpper(r):
			b.WriteByte('U')
		case unicode.IsLetter(r):
			b.WriteByte('l')
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// fakeIDAt is the n-th invented id of a shape: same length, same character classes.
func fakeIDAt(shape string, n int) string {
	rs := []rune(shape)
	b := stream("id|"+shape, n, len(rs))
	out := make([]rune, len(rs))
	for i, c := range rs {
		switch c {
		case 'd':
			out[i] = '0' + rune(b[i]%10)
		case 'U':
			out[i] = 'A' + rune(b[i]%26)
		case 'l':
			out[i] = 'a' + rune(b[i]%26)
		default:
			out[i] = c
		}
	}
	return string(out)
}

// A fake US number is area code, 555, 01, two digits: the range set aside for fiction.
var fakeAreaCodes = []string{"202", "212", "303", "415", "617", "646", "702", "818", "917", "305"}

const maxFakePhones = 1000

func fakeNationalAt(n int) string {
	return fakeAreaCodes[(n/100)%len(fakeAreaCodes)] + "555" + fmt.Sprintf("01%02d", n%100)
}

// fakeIntlAt is the n-th invented number of another length: 99, then the counter.
func fakeIntlAt(n, digits int) string {
	body := fmt.Sprintf("%d", n)
	if pad := digits - 2 - len(body); pad > 0 {
		body = strings.Repeat("0", pad) + body
	}
	return ("99" + body)[:max(digits, 3)]
}

var (
	firstSyllA = []string{"Zo", "Ka", "Ve", "Mi", "Lu", "Ta", "Ro", "Ni", "Pe", "Sa"}
	firstSyllB = []string{"lan", "mir", "dra", "vek", "sol", "nox", "tia", "bren", "kel", "dun"}
	lastSyllA  = []string{"Vor", "Hal", "Mer", "Tov", "Bel", "Cor", "Dun", "Fel"}
	lastSyllB  = []string{"wick", "stad", "moor", "gren", "haven", "quist", "ridge", "hollow"}
)

const maxFakePeople = 1600 // first and last names pair up without repeating

func fakeFirstAt(n int) string {
	return firstSyllA[n%len(firstSyllA)] + firstSyllB[(n/len(firstSyllA))%len(firstSyllB)]
}
func fakeLastAt(n int) string {
	return lastSyllA[n%len(lastSyllA)] + lastSyllB[(n/len(lastSyllA))%len(lastSyllB)]
}

var fakeWordList = strings.Fields(`amber anchor apple arrow autumn basket beacon birch bridge brook candle canyon cedar
cinder clover cobalt copper cricket crystal dawn delta ember falcon feather fern field flint forest garnet glacier granite
harbor hazel heron hollow indigo island jasmine juniper kettle lantern lemon linen lotus maple marble meadow mist moss
nectar nickel oak olive orchard otter pebble pepper pine plum quartz quill raven reed ribbon river saffron sage silver
slate sparrow spruce stone summit thistle timber tulip valley velvet violet walnut willow winter yarrow zephyr`)

func fakeWordsAt(n, targetLen int) string {
	if targetLen <= 0 {
		return ""
	}
	b := stream("words", n, 2*300)
	var words []string
	total := 0
	for i := 0; total < targetLen && i < 300; i++ {
		w := fakeWordList[(int(b[2*i])<<8|int(b[2*i+1]))%len(fakeWordList)]
		if i == 0 {
			w = strings.ToUpper(w[:1]) + w[1:]
		}
		words = append(words, w)
		total += len(w) + 1
	}
	return strings.Join(words, " ")
}

func fakeURLAt(n int) string   { return fmt.Sprintf("https://fixture.invalid/u%d", n) }
func fakeEmailAt(n int) string { return fmt.Sprintf("person%d@fixture.invalid", n) }

const maxFakeBytes = 256

func fakeBytesAt(n, length int) []byte { return stream("bytes", n, min(length, maxFakeBytes)) }

// ---- what was real: kept in memory for the run only, never written ----

type realSet struct {
	strs   map[string]bool // every string value (not the kept classes)
	long   []string        // those of 6 or more characters outside the words class, for the substring check
	digits map[string]bool // digits of anything with seven or more, whole and its last ten
	bytes  map[string]bool
	ints   map[int64]bool // large numbers that are not times
}

func newRealSet() *realSet {
	return &realSet{strs: map[string]bool{}, digits: map[string]bool{}, bytes: map[string]bool{}, ints: map[int64]bool{}}
}

func digitsOf(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func (r *realSet) addString(s string, words bool) {
	if s == "" || r.strs[s] || !variable(shapeOf(s)) {
		return
	}
	r.strs[s] = true
	if !words && len(s) >= 6 {
		r.long = append(r.long, s)
	}
	if d := digitsOf(s); len(d) >= 7 {
		r.digits[d] = true
		r.digits[d[max(0, len(d)-10):]] = true
	}
}

// ---- classes ----

type class int

const (
	cKeep   class = iota // names no one: copied as it is
	cText                // words: replaced by invented words of about the same length
	cName                // a person's or sender's name, told by shape
	cPhone               // a number or sender, told by shape
	cID                  // an opaque id: same shape, invented
	cURL                 // replaced by an invented address
	cFile                // a file name: the extension is kept
	cShape               // no rule names it: told by shape (and reported by field name)
	cTime                // microseconds since 1970: shifted by whole weeks
	cTimeMS              // milliseconds since 1970: shifted by whole weeks
)

var textFields = map[string]bool{"content": true, "displayContent": true, "subject": true, "errMsg": true, "statusText": true, "RCSGroupName": true}
var nameFields = map[string]bool{"name": true, "firstName": true, "fullName": true, "displayName": true, "nameAgain": true, "carrierName": true}
var phoneFields = map[string]bool{"number": true, "number2": true, "formattedNumber": true, "maybePhoneNumber": true, "formattedPhoneNumber": true, "internationalPhoneNumber": true, "rcsAddress1": true, "rcsAddress2": true}
var timeFields = map[string]class{"timestamp": cTime, "lastMessageTimestamp": cTime, "unknownTimestamp": cTime, "lastItemTimestamp": cTime, "timestampMS": cTimeMS}

// classOf is the rule for a string or integer field, by its name.
func classOf(fd protoreflect.FieldDescriptor) class {
	name := string(fd.Name())
	switch fd.Kind() {
	case protoreflect.StringKind:
		switch {
		case name == "mimeType":
			return cKeep
		case name == "mediaName":
			return cFile
		case textFields[name]:
			return cText
		case nameFields[name]:
			return cName
		case phoneFields[name]:
			return cPhone
		case name == "ID" || name == "otherParticipants" || strings.HasSuffix(name, "ID") || strings.HasSuffix(name, "IDs") || strings.HasSuffix(name, "Id") || strings.HasSuffix(name, "HexColor") || name == "colorHex":
			return cID
		case strings.HasSuffix(name, "URL") || strings.HasSuffix(name, "Uri") || strings.HasSuffix(name, "URI"):
			return cURL
		}
		return cShape
	case protoreflect.Int64Kind, protoreflect.Sint64Kind, protoreflect.Sfixed64Kind:
		if c, ok := timeFields[name]; ok {
			return c
		}
	}
	return cShape
}

func isIntKind(k protoreflect.Kind) bool {
	switch k {
	case protoreflect.Int32Kind, protoreflect.Int64Kind, protoreflect.Sint32Kind, protoreflect.Sint64Kind,
		protoreflect.Sfixed32Kind, protoreflect.Sfixed64Kind:
		return true
	}
	return false
}

func shortDigits(s string) bool {
	if s == "" || len(s) > 3 {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// ---- the faker ----

type faker struct {
	real     *realSet
	shift    int64 // microseconds subtracted from every time
	maps     map[string]string
	phones   map[string]string // the number's digits as the phone gave them -> the invented national digits
	bytesMap map[string][]byte
	n        struct{ id, phone, intl, person, words, url, email, bytes int }

	// what the run did, as names and counts only
	Fallback map[string]int // fields told by shape because no rule names them
	Unknown  map[string]int // messages whose unknown fields were dropped
	BigInts  map[string]int // fields whose large number was replaced
	err      error
}

func newFaker(real *realSet, shiftWeeks int) *faker {
	return &faker{
		real: real, shift: int64(shiftWeeks) * 7 * 24 * 3600 * 1e6,
		maps: map[string]string{}, phones: map[string]string{}, bytesMap: map[string][]byte{},
		Fallback: map[string]int{}, Unknown: map[string]int{}, BigInts: map[string]int{},
	}
}

func (f *faker) fail(format string, args ...any) {
	if f.err == nil {
		f.err = fmt.Errorf(format, args...)
	}
}

// pick takes invented values from gen until one is not a real value.
func (f *faker) pick(counter *int, gen func(n int) string) string {
	for tries := 0; ; tries++ {
		c := gen(*counter)
		*counter++
		if !f.real.strs[c] {
			return c
		}
		if tries >= maxPicks {
			f.fail("could not invent a value that differs from every real one")
			return c
		}
	}
}

// maxPicks bounds the search for an invented value that is not a real one.
const maxPicks = 20000

// variable says a shape has a position the generator can vary: a digit or a letter. A
// value with none (an emoji, punctuation) names no one and is left as it is.
func variable(shape string) bool { return strings.ContainsAny(shape, "dUl") }

func (f *faker) id(real string) string {
	if shortDigits(real) || real == "" || !variable(shapeOf(real)) {
		return real
	}
	key := "id|" + real
	if v, ok := f.maps[key]; ok {
		return v
	}
	shape := shapeOf(real)
	v := f.pick(&f.n.id, func(n int) string { return fakeIDAt(shape, n) })
	f.maps[key] = v
	return v
}

func (f *faker) words(real string) string {
	key := "words|" + real
	if v, ok := f.maps[key]; ok {
		return v
	}
	target := min(len([]rune(real)), 400)
	v := f.pick(&f.n.words, func(n int) string { return fakeWordsAt(n, target) })
	f.maps[key] = v
	return v
}

func (f *faker) person(real string) string {
	key := "person|" + real
	if v, ok := f.maps[key]; ok {
		return v
	}
	if f.n.person >= maxFakePeople {
		f.fail("more than %d distinct names to invent", maxFakePeople)
		return "X"
	}
	words := len(strings.Fields(real))
	v := f.pick(&f.n.person, func(n int) string {
		if words <= 1 {
			return fakeFirstAt(n)
		}
		return fakeFirstAt(n) + " " + fakeLastAt(n)
	})
	f.maps[key] = v
	return v
}

// phone invents a number in the same shape: the same punctuation, the same digit count,
// and the same invented digits for the same real number however it is written.
func (f *faker) phone(real string) string {
	d := digitsOf(real)
	us := len(d) == 11 && d[0] == '1' || len(d) == 10
	national := d
	if len(d) == 11 && d[0] == '1' {
		national = d[1:]
	}
	key := "phone|" + national
	fake, ok := f.phones[key]
	if !ok {
		if us {
			if f.n.phone >= maxFakePhones {
				f.fail("more than %d distinct numbers to invent", maxFakePhones)
				return real[:0]
			}
			fake = f.pickPhone(func(n int) string { return fakeNationalAt(n) }, &f.n.phone)
		} else {
			fake = f.pickPhone(func(n int) string { return fakeIntlAt(n, len(d)) }, &f.n.intl)
		}
		f.phones[key] = fake
	}
	digits := fake
	if len(d) == 11 && d[0] == '1' {
		digits = "1" + fake
	}
	var b strings.Builder
	i := 0
	for _, r := range real {
		if r >= '0' && r <= '9' && i < len(digits) {
			b.WriteByte(digits[i])
			i++
		} else if r >= '0' && r <= '9' {
			b.WriteRune('0')
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func (f *faker) pickPhone(gen func(n int) string, counter *int) string {
	for tries := 0; ; tries++ {
		c := gen(*counter)
		*counter++
		if !f.real.digits[c] {
			return c
		}
		if tries >= maxPicks {
			f.fail("could not invent a number that differs from every real one")
			return c
		}
	}
}

func (f *faker) url(real string) string {
	key := "url|" + real
	if v, ok := f.maps[key]; ok {
		return v
	}
	v := f.pick(&f.n.url, fakeURLAt)
	f.maps[key] = v
	return v
}

func (f *faker) email(real string) string {
	key := "email|" + real
	if v, ok := f.maps[key]; ok {
		return v
	}
	v := f.pick(&f.n.email, fakeEmailAt)
	f.maps[key] = v
	return v
}

// file keeps the extension of a file name and invents the rest.
func (f *faker) file(real string) string {
	dot := strings.LastIndex(real, ".")
	if dot <= 0 || len(real)-dot > 6 {
		return f.id(real)
	}
	return f.idForce(real[:dot]) + real[dot:]
}

// idForce is id without the short-digits exemption (a file's base name is never structural).
func (f *faker) idForce(real string) string {
	if real == "" || !variable(shapeOf(real)) {
		return real
	}
	key := "idf|" + real
	if v, ok := f.maps[key]; ok {
		return v
	}
	shape := shapeOf(real)
	v := f.pick(&f.n.id, func(n int) string { return fakeIDAt(shape, n) })
	f.maps[key] = v
	return v
}

func (f *faker) bytes(real []byte) []byte {
	if len(real) == 0 {
		return real
	}
	if v, ok := f.bytesMap[string(real)]; ok {
		return v
	}
	for tries := 0; ; tries++ {
		c := fakeBytesAt(f.n.bytes, len(real))
		f.n.bytes++
		if !f.real.bytes[string(c)] || tries >= maxPicks {
			f.bytesMap[string(real)] = c
			return c
		}
	}
}

// shaped tells a value by its shape and invents one like it. words says what an
// unshaped value becomes: a person's name, words, or (for fields no rule names) an id.
func (f *faker) shaped(real string, other class) string {
	t := strings.TrimSpace(real)
	switch {
	case t == "":
		return real
	case strings.HasPrefix(t, "http://") || strings.HasPrefix(t, "https://"):
		return f.url(real)
	case !strings.ContainsAny(t, " \t\n") && strings.Contains(t, "@") && looksLikeEmail(t):
		return f.email(real)
	case isPhoneShaped(t):
		return f.phone(real)
	case isDigitsOnly(t) && len(t) <= 8:
		return f.id(real)
	}
	token := !strings.ContainsAny(t, " \t\n") && len(t) <= 64
	switch other {
	case cName:
		// one word in capitals, or with digits in it, is a sender's name: it stays one
		if token && (strings.ToUpper(t) == t || strings.IndexFunc(t, unicode.IsDigit) >= 0) {
			return f.idForce(real)
		}
		return f.person(real)
	case cShape:
		if token {
			return f.idForce(real)
		}
		return f.words(real)
	}
	return f.words(real)
}

func looksLikeEmail(s string) bool { _, err := mail.ParseAddress(s); return err == nil }

func isDigitsOnly(s string) bool {
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return s != ""
}

// isPhoneShaped is a number: digits with + ( ) - . and spaces, seven digits or more.
func isPhoneShaped(s string) bool {
	d := 0
	for _, r := range s {
		switch {
		case r >= '0' && r <= '9':
			d++
		case strings.ContainsRune("+()-.  ", r):
		default:
			return false
		}
	}
	return d >= 7 && !(isDigitsOnly(s) && len(s) <= 8)
}

// ---- the walk ----

// anonymize replaces what is private in a message, in place. Call it on a clone.
func (f *faker) anonymize(m protoreflect.Message) {
	if u := m.GetUnknown(); len(u) > 0 {
		f.Unknown[string(m.Descriptor().FullName())]++
		m.SetUnknown(nil)
	}
	md := m.Descriptor()
	full := string(md.FullName())

	group := false
	if full == "conversations.Conversation" {
		group = m.Get(md.Fields().ByName("isGroupChat")).Bool() || m.Get(md.Fields().ByName("otherParticipants")).List().Len() > 1
	}
	var fakeFull string
	var realFull string
	if full == "conversations.Participant" {
		realFull = m.Get(md.Fields().ByName("fullName")).String()
		if realFull != "" {
			fakeFull = f.shaped(realFull, cName)
			m.Set(md.Fields().ByName("fullName"), protoreflect.ValueOfString(fakeFull))
		}
	}

	fields := md.Fields()
	for i := 0; i < fields.Len(); i++ {
		fd := fields.Get(i)
		if !m.Has(fd) {
			continue
		}
		name := string(fd.Name())
		if full == "conversations.Participant" && name == "fullName" {
			continue
		}
		switch {
		case fd.IsMap():
			m.Clear(fd) // none in these messages; a map would carry values nothing names
			f.Fallback[full+"."+name+" (dropped map)"]++
		case fd.IsList():
			list := m.Mutable(fd).List()
			for j := 0; j < list.Len(); j++ {
				if fd.Message() != nil {
					f.anonymize(list.Get(j).Message())
				} else {
					list.Set(j, f.scalar(fd, list.Get(j), full))
				}
			}
		case fd.Message() != nil:
			f.anonymize(m.Mutable(fd).Message())
		default:
			v := m.Get(fd)
			switch {
			case full == "conversations.Participant" && name == "firstName" && realFull != "" && v.String() == strings.Fields(realFull)[0]:
				// the first name is the first word of the invented full name
				m.Set(fd, protoreflect.ValueOfString(strings.Fields(fakeFull)[0]))
			case full == "conversations.Conversation" && name == "name" && group:
				m.Set(fd, protoreflect.ValueOfString(f.words(v.String())))
			default:
				m.Set(fd, f.scalar(fd, v, full))
			}
		}
	}
}

// scalar replaces one string, bytes or number.
func (f *faker) scalar(fd protoreflect.FieldDescriptor, v protoreflect.Value, parent string) protoreflect.Value {
	field := parent + "." + string(fd.Name())
	switch k := fd.Kind(); {
	case k == protoreflect.StringKind:
		s := v.String()
		switch c := classOf(fd); c {
		case cKeep:
			return v
		case cText:
			return protoreflect.ValueOfString(f.words(s))
		case cName:
			return protoreflect.ValueOfString(f.shaped(s, cName))
		case cPhone:
			return protoreflect.ValueOfString(f.shaped(s, cShape))
		case cID:
			return protoreflect.ValueOfString(f.id(s))
		case cURL:
			if s == "" {
				return v
			}
			return protoreflect.ValueOfString(f.url(s))
		case cFile:
			return protoreflect.ValueOfString(f.file(s))
		default:
			if s != "" {
				f.Fallback[field]++
			}
			return protoreflect.ValueOfString(f.shaped(s, cShape))
		}
	case k == protoreflect.BytesKind:
		return protoreflect.ValueOfBytes(f.bytes(v.Bytes()))
	case isIntKind(k):
		n := v.Int()
		switch classOf(fd) {
		case cTime:
			if n == 0 {
				return v
			}
			return protoreflect.ValueOfInt64(n - f.shift)
		case cTimeMS:
			if n == 0 {
				return v
			}
			return protoreflect.ValueOfInt64(n - f.shift/1000)
		}
		if n >= 1e9 || n <= -1e9 {
			f.BigInts[field]++
			if k == protoreflect.Int32Kind || k == protoreflect.Sint32Kind || k == protoreflect.Sfixed32Kind {
				return protoreflect.ValueOfInt32(int32(f.bigNumberLike(n) % 2000000000))
			}
			return protoreflect.ValueOfInt64(f.bigNumberLike(n))
		}
	case isUintKind(k):
		if n := v.Uint(); n >= 1e9 {
			f.BigInts[field]++
			big := uint64(f.bigNumberLike(int64(min(n, math.MaxInt64))))
			if k == protoreflect.Uint32Kind || k == protoreflect.Fixed32Kind {
				return protoreflect.ValueOfUint32(uint32(big % 4000000000))
			}
			return protoreflect.ValueOfUint64(big)
		}
	}
	return v
}

func isUintKind(k protoreflect.Kind) bool {
	switch k {
	case protoreflect.Uint32Kind, protoreflect.Uint64Kind, protoreflect.Fixed32Kind, protoreflect.Fixed64Kind:
		return true
	}
	return false
}

func (f *faker) bigNumberLike(n int64) int64 {
	digits := len(fmt.Sprintf("%d", int64(math.Abs(float64(n)))))
	b := stream("bigint", f.n.id, digits)
	f.n.id++
	v := int64(1)
	for i := 1; i < digits && i < 18; i++ {
		v = v*10 + int64(b[i]%10)
	}
	return v
}

// ---- reading what was real, and checking nothing of it is left ----

// harvest records every private value of a message into the real set.
func (r *realSet) harvest(m protoreflect.Message) {
	md := m.Descriptor()
	fields := md.Fields()
	for i := 0; i < fields.Len(); i++ {
		fd := fields.Get(i)
		if !m.Has(fd) {
			continue
		}
		switch {
		case fd.IsMap():
		case fd.IsList():
			list := m.Get(fd).List()
			for j := 0; j < list.Len(); j++ {
				if fd.Message() != nil {
					r.harvest(list.Get(j).Message())
				} else {
					r.leaf(fd, list.Get(j))
				}
			}
		case fd.Message() != nil:
			r.harvest(m.Get(fd).Message())
		default:
			r.leaf(fd, m.Get(fd))
		}
	}
}

func (r *realSet) leaf(fd protoreflect.FieldDescriptor, v protoreflect.Value) {
	switch k := fd.Kind(); {
	case k == protoreflect.StringKind:
		c := classOf(fd)
		if c != cKeep {
			r.addString(v.String(), c == cText)
		}
	case k == protoreflect.BytesKind:
		if len(v.Bytes()) >= 4 {
			r.bytes[string(v.Bytes())] = true
		}
	case isIntKind(k):
		if c := classOf(fd); c != cTime && c != cTimeMS {
			if n := v.Int(); n >= 1e9 || n <= -1e9 {
				r.ints[n] = true
			}
		}
	case isUintKind(k):
		if n := v.Uint(); n >= 1e9 && n <= math.MaxInt64 {
			r.ints[int64(n)] = true
		}
	}
}

// leaks lists, by field name, every private value of an anonymized message that is still
// a real one. It never returns a value.
func (r *realSet) leaks(m protoreflect.Message, path string) []string {
	var out []string
	md := m.Descriptor()
	fields := md.Fields()
	for i := 0; i < fields.Len(); i++ {
		fd := fields.Get(i)
		if !m.Has(fd) {
			continue
		}
		at := path + "." + string(fd.Name())
		switch {
		case fd.IsMap():
			out = append(out, at+" (a map survived)")
		case fd.IsList():
			list := m.Get(fd).List()
			for j := 0; j < list.Len(); j++ {
				if fd.Message() != nil {
					out = append(out, r.leaks(list.Get(j).Message(), at)...)
				} else if r.leafLeaks(fd, list.Get(j)) {
					out = append(out, at)
				}
			}
		case fd.Message() != nil:
			out = append(out, r.leaks(m.Get(fd).Message(), at)...)
		default:
			if r.leafLeaks(fd, m.Get(fd)) {
				out = append(out, at)
			}
		}
	}
	if len(m.GetUnknown()) > 0 {
		out = append(out, path+" (unknown fields survived)")
	}
	return out
}

func (r *realSet) leafLeaks(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
	switch k := fd.Kind(); {
	case k == protoreflect.StringKind:
		c := classOf(fd)
		s := v.String()
		if c == cKeep || s == "" || shortDigits(s) || !variable(shapeOf(s)) {
			return false
		}
		if r.strs[s] {
			return true
		}
		if c != cText {
			for _, real := range r.long {
				if strings.Contains(s, real) {
					return true
				}
			}
		}
		if d := digitsOf(s); len(d) >= 7 && (r.digits[d] || r.digits[d[max(0, len(d)-10):]]) {
			return true
		}
	case k == protoreflect.BytesKind:
		return len(v.Bytes()) >= 4 && r.bytes[string(v.Bytes())]
	case isIntKind(k):
		c := classOf(fd)
		return c != cTime && c != cTimeMS && r.ints[v.Int()]
	case isUintKind(k):
		return v.Uint() <= math.MaxInt64 && r.ints[int64(v.Uint())]
	}
	return false
}

// leaksInBytes finds a real value of the harvested kinds inside serialized bytes.
func (r *realSet) leaksInBytes(data []byte) bool {
	s := string(data)
	for _, real := range r.long {
		if strings.Contains(s, real) {
			return true
		}
	}
	for b := range r.bytes {
		if strings.Contains(s, b) {
			return true
		}
	}
	return false
}

// clone and anonymize in one step.
func (f *faker) fake(m proto.Message) proto.Message {
	c := proto.Clone(m)
	f.anonymize(c.ProtoReflect())
	return c
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
