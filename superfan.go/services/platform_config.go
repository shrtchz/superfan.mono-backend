package services

// GetPointsToNairaRate returns the platform's points-to-naira conversion rate
// from platform settings, falling back to the environment configuration.
func GetPointsToNairaRate() int {
	return getPointsToNairaRate()
}
