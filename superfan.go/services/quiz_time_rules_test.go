package services

import (
	"reflect"
	"testing"
)

func TestAllowedQuizDurations(t *testing.T) {
	cases := map[int][]int{
		5:  {5},
		10: {5, 10},
		15: {10, 15},
		20: {10, 15, 20},
		25: {10, 15, 20, 25},
		30: {15, 20, 25, 30},
	}

	for questionCount, expected := range cases {
		if got := allowedQuizDurations(questionCount); !reflect.DeepEqual(got, expected) {
			t.Fatalf("allowedQuizDurations(%d) = %v, want %v", questionCount, got, expected)
		}
	}
}

func TestIsValidQuizTimePair(t *testing.T) {
	valid := [][2]int{
		{5, 5},
		{10, 5},
		{10, 10},
		{15, 10},
		{15, 15},
		{20, 10},
		{20, 20},
		{25, 10},
		{25, 25},
		{30, 15},
		{30, 30},
	}
	for _, pair := range valid {
		if !isValidQuizTimePair(pair[0], pair[1]) {
			t.Fatalf("expected pair %d questions / %d minutes to be valid", pair[0], pair[1])
		}
	}

	invalid := [][2]int{
		{5, 10},
		{10, 15},
		{25, 5},
		{30, 5},
		{30, 10},
		{30, 35},
		{30, 40},
		{50, 15},
		{25, 30},
	}
	for _, pair := range invalid {
		if isValidQuizTimePair(pair[0], pair[1]) {
			t.Fatalf("expected pair %d questions / %d minutes to be invalid", pair[0], pair[1])
		}
	}
}

func TestResolveQuizTimePair(t *testing.T) {
	questionCount, duration, err := resolveQuizTimePair("", "")
	if err != nil || questionCount != 10 || duration != 5 {
		t.Fatalf("defaults = (%d, %d, %v), want (10, 5, nil)", questionCount, duration, err)
	}

	questionCount, duration, err = resolveQuizTimePair("Q30", "T25")
	if err != nil || questionCount != 30 || duration != 25 {
		t.Fatalf("prefixed pair = (%d, %d, %v), want (30, 25, nil)", questionCount, duration, err)
	}

	rejected := [][2]string{
		{"30", "unlimited"},
		{"30", "timefree"},
		{"30", "40"},
		{"25", "5"},
		{"50", "15"},
		{"", "unlimited"},
	}
	for _, raw := range rejected {
		if _, _, err := resolveQuizTimePair(raw[0], raw[1]); err == nil {
			t.Fatalf("expected questionPreference=%q timePreference=%q to be rejected", raw[0], raw[1])
		}
	}
}

func TestParseQuizTimePreferenceRejectsUntimed(t *testing.T) {
	for _, raw := range []string{"unlimited", "UNLIMITED", "timefree", "TIMEFREE"} {
		if _, err := parseQuizTimePreference(raw); err == nil {
			t.Fatalf("expected %q to be rejected", raw)
		}
	}
}
