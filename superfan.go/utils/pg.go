package utils

import (
	"log"
	"net/url"
	"os"
	"strings"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

var DB *gorm.DB

// ensureUTCTimezoneDSN pins the Postgres session timezone to UTC unless already configured.
func ensureUTCTimezoneDSN(dsn string) string {
	trimmed := strings.TrimSpace(dsn)
	if trimmed == "" || strings.Contains(strings.ToLower(trimmed), "timezone=") {
		return dsn
	}
	if strings.HasPrefix(trimmed, "postgres://") || strings.HasPrefix(trimmed, "postgresql://") {
		if parsed, err := url.Parse(trimmed); err == nil {
			q := parsed.Query()
			q.Set("TimeZone", "UTC")
			parsed.RawQuery = q.Encode()
			return parsed.String()
		}
	}
	return trimmed + " TimeZone=UTC"
}

// ConnectPostgres connects to the PostgreSQL database using the provided DATABASE_URL
func ConnectPostgres(dsn string) {
	var err error

	newLogger := logger.New(
		log.New(os.Stdout, "\r\n", log.LstdFlags),
		logger.Config{
			SlowThreshold:             1 * time.Second, // Prevents false-positive SLOW SQL warnings during startup schema reflection (~200-250ms)
			LogLevel:                  logger.Warn,
			IgnoreRecordNotFoundError: true,
			Colorful:                  true,
		},
	)

	DB, err = gorm.Open(postgres.New(postgres.Config{
		DSN:                  ensureUTCTimezoneDSN(dsn),
		PreferSimpleProtocol: true, // Prevents prepared statement name collisions (SQLSTATE 08P01)
	}), &gorm.Config{
		Logger:      newLogger,
		PrepareStmt: false,
		NowFunc: func() time.Time {
			return time.Now().UTC()
		},
	})
	if err != nil {
		log.Fatalf("Failed to connect to PostgreSQL database: %v", err)
	}

	log.Println("PostgreSQL connection established successfully")
}
