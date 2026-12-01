package main

import (
	"fmt"
	"regexp"
)

var unknownPairing = regexp.MustCompile(`unknown error pairing: (\d+)/(\S+)`)

// classifyPairingText says what a pairing error means in plain words. "3/32" is the
// refusal Google gives when its pairing step is newer than the library copy, or newer than
// the Messages app on the phone supports (issue 91 of mautrix/gmessages; issue 300 of
// MaxGhenis/openmessage).
func classifyPairingText(msg string) string {
	m := unknownPairing.FindStringSubmatch(msg)
	switch {
	case m == nil:
		return "pairing failed: " + msg
	case m[1] == "3" && m[2] == "32":
		return "Google refused the pairing with its error 3/32. This means the copy of the Messages library in this program is too old for the Messages app on the phone, or the phone is on the Google Messages beta. Check the phone is on the stable app (Play Store, Google Messages, leave the beta program), and that go.mod pins the newest mautrix-gmessages; then run sign-in again"
	default:
		return fmt.Sprintf("Google refused the pairing with an error this program does not know (%s/%s). Check go.mod pins the newest mautrix-gmessages and try again", m[1], m[2])
	}
}
