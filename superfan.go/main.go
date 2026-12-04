package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"time"

	sentry "github.com/getsentry/sentry-go"
	sentrygin "github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"
	_ "github.com/joho/godotenv/autoload"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"go.mongodb.org/mongo-driver/v2/mongo/readpref"
	"quiz.superfan.com/apis/utils"

	"quiz.superfan.com/apis/controllers"
	"quiz.superfan.com/apis/middleware"
	"quiz.superfan.com/apis/models"
	"quiz.superfan.com/apis/services"

	paymentControllers "quiz.superfan.com/apis/controllers"
	"quiz.superfan.com/apis/services/payment"
	"quiz.superfan.com/apis/services/payment/providers"
)

var (
	server      *gin.Engine
	qs          services.QuizService
	qsc         *controllers.QuizSubmissionController
	qc          *controllers.QuizController
	ctx         context.Context
	mongoclient *mongo.Client
	// err         error

	// Payment
	paymentSvc  *payment.PaymentService
	paymentCtrl *paymentControllers.PaymentController

	// Ads
	adsSvc  services.AdsService
	adsCtrl *controllers.AdsController

	// Ledger
	ledgerSvc  services.LedgerService
	ledgerCtrl *controllers.LedgerController
)

type AppError struct {
	Status  int    `json:"-"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type Config struct {
	Logs     LogConfig
	Port     string
	MongoURI string
}

type LogConfig struct {
	Style string
	Level string
}

func (e *AppError) Error() string {
	return e.Message
}

var (
	ErrNotFound     = &AppError{Status: 404, Code: "NOT_FOUND", Message: "resource not found"}
	ErrUnauthorized = &AppError{Status: 401, Code: "UNAUTHORIZED", Message: "authentication required"}
	ErrBadRequest   = &AppError{Status: 400, Code: "BAD_REQUEST", Message: "invalid request"}
)

// use os package to get the env variable which is already set
// func envVariable(key string) string {

//   // set env variable using os package
//   os.Setenv(key, "MONGO_URI")

//   // return the env variable using os package
//   return os.Getenv(key)
// }

// ErrorHandler is a middleware that catches errors set via c.Error().
func ErrorHandler() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Next()

		if len(c.Errors) == 0 {
			return
		}

		err := c.Errors.Last().Err
		var appErr *AppError
		if errors.As(err, &appErr) {
			utils.SendError(c, appErr.Status, appErr.Code, appErr.Message)
		} else {
			utils.SendError(c, http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "an unexpected error occurred")
		}
	}
}

func init() {
	utils.LoadEnv()
	get := utils.GetEnvWithKey

	sentryDsn := get("SENTRY_DSN")
	if sentryDsn != "" {
		err := sentry.Init(sentry.ClientOptions{
			Dsn:              sentryDsn,
			EnableTracing:    true,
			TracesSampleRate: 1.0,
			AttachStacktrace: true,
			Environment:      os.Getenv("GIN_MODE"),
		})
		if err != nil {
			log.Printf("sentry.Init failed: %v", err)
		} else {
			log.Println("Sentry initialized successfully")
		}
	} else {
		log.Println("SENTRY_DSN not set; skipping Sentry initialization")
	}

	posthogKey := get("POSTHOG_API_KEY")
	if posthogKey == "" {
		posthogKey = get("POSTHOG_KEY")
	}
	posthogHost := get("POSTHOG_HOST")
	if posthogHost == "" {
		posthogHost = "https://us.i.posthog.com"
	}
	utils.InitPostHog(posthogKey, posthogHost)

	mongoURI := get("MONGO_URI")

	if mongoURI == "" {
		log.Fatal("MONGO_URI environment variable is required")
	}

	pgURI := get("DATABASE_URL")
	if pgURI != "" {
		utils.ConnectPostgres(pgURI)
		if utils.DB != nil {
			if err := utils.DB.AutoMigrate(&models.AdCampaign{}, &models.AdPlacement{}, &models.AdEvent{}, &models.PaymentIntent{}, &models.WalletTransaction{}, &models.LedgerJournalLine{}, &models.LedgerApproval{}, &models.ReconciliationStatementRow{}, &models.ReconciliationResolution{}, &models.LedgerPeriodClose{}, &models.BankStatementProfile{}, &models.ProviderReportPull{}, &models.LedgerReconciliationCheck{}); err != nil {
				log.Fatalf("failed to migrate ads, payment intent and ledger tables: %v", err)
			}
			if err := utils.DB.Exec(`ALTER TABLE "AdCampaign" ADD COLUMN IF NOT EXISTS "placementType" TEXT`).Error; err != nil {
				log.Fatalf("failed to migrate AdCampaign.placementType: %v", err)
			}
			if err := utils.DB.Exec(`ALTER TABLE "AdPlacement" ADD COLUMN IF NOT EXISTS "placementType" TEXT`).Error; err != nil {
				log.Fatalf("failed to migrate AdPlacement.placementType: %v", err)
			}
			if err := utils.DB.Exec(`ALTER TABLE "WalletTransaction" ADD COLUMN IF NOT EXISTS "provider" VARCHAR(64), ADD COLUMN IF NOT EXISTS "fee" DOUBLE PRECISION DEFAULT 0, ADD COLUMN IF NOT EXISTS "net_amount" DOUBLE PRECISION`).Error; err != nil {
				log.Fatalf("failed to migrate WalletTransaction columns: %v", err)
			}
		}
	} else {
		log.Println("DATABASE_URL environment variable is not set; skipping PostgreSQL connection")
	}

	ctx = context.Background()

	clientOptions := options.Client().ApplyURI(mongoURI)

	var mongoclient *mongo.Client
	var err error
	maxRetries := 10

	for i := 0; i < maxRetries; i++ {
		mongoclient, err = mongo.Connect(clientOptions)
		if err == nil {
			err = mongoclient.Ping(ctx, readpref.Primary())
			if err == nil {
				break
			}
		}
		log.Printf("Failed to connect to MongoDB, retrying in 2 seconds... (%d/%d)", i+1, maxRetries)
		time.Sleep(2 * time.Second)
	}

	if err != nil {
		log.Fatal("error  while trying to ping/connect mongo after retries: ", err)
	}

	fmt.Println("mongo connection established")

	quizdb := mongoclient.Database("quizdb")

	quizc := quizdb.Collection("quiz")
	quizcategory := quizdb.Collection("quiz_category")
	liveQuizc := quizdb.Collection("livequiz")
	services.BackfillLiveQuizCreator(liveQuizc)
	quizSubmissionc := quizdb.Collection("quiz_submissions")

	// Wire QuizService
	qs = services.NewQuizService(quizc, quizcategory, liveQuizc, quizSubmissionc, ctx)

	qsImpl, ok := qs.(*services.QuizServiceImpl)
	if !ok {
		log.Fatal("failed to assert QuizService to *QuizServiceImpl")
	}

	// Wire controllers
	qsc = controllers.NewQuizSubmissionController(qsImpl)
	qc = controllers.NewQuizController(qs)

	// Wire Payment
	monnifyAPIKey := get("PROD_MONNIFY_API_KEY")
	if monnifyAPIKey == "" {
		monnifyAPIKey = get("MONNIFY_API_KEY")
	}
	monnifySecretKey := get("PROD_MONNIFY_SECRET_KEY")
	if monnifySecretKey == "" {
		monnifySecretKey = get("MONNIFY_SECRET_KEY")
	}
	monnifyURI := get("MONNIFY_URI")
	monnifyContractCode := providers.ResolveMonnifyContractCode(monnifyAPIKey)
	monnify := providers.NewMonnifyProvider(monnifyAPIKey, monnifySecretKey, monnifyURI, monnifyContractCode)
	bitnobURL := get("BITNOB_URL")
	if bitnobURL == "" {
		bitnobURL = "https://api.bitnob.co"
	}
	bitnob := providers.NewBitnobProvider(get("BITNOB_SECRET_KEY"), bitnobURL)
	paymentSvc = payment.NewPaymentService(utils.DB, monnify, bitnob)
	paymentCtrl = paymentControllers.NewPaymentController(paymentSvc)

	// Wire Ads
	adsSvc = services.NewAdsService(utils.DB)
	adsCtrl = controllers.NewAdsController(adsSvc)

	// Wire Ledger
	ledgerSvc = services.NewLedgerService(utils.DB)
	ledgerCtrl = controllers.NewLedgerController(ledgerSvc)
	if utils.DB != nil {
		go services.RunLedgerReconciliationScheduler(ctx, ledgerSvc)
	}

	// Launch Airtable sync in the background
	go services.SyncFromAirtable(qs)

	// Launch live quiz finaliser (one-shot timers based on quizFinishDate)
	finaliser := services.NewLiveQuizFinaliser(liveQuizc)
	services.LiveQuizFinaliserInstance = finaliser
	finaliser.Start()

	// Launch background Ledger event listener
	go func() {
		for wTx := range utils.LedgerEvents {
			controllers.BroadcastLedgerUpdate(wTx)
		}
	}()

	server = gin.New()
	server.Use(sentrygin.New(sentrygin.Options{
		Repanic: true,
	}))
	server.Use(middleware.PostHogMiddleware())
	server.Use(gin.Logger())
	server.Use(middleware.CORSMiddleware())
	server.Use(gin.CustomRecovery(func(c *gin.Context, recovered interface{}) {
		msg := "an unexpected error occurred"
		if err, ok := recovered.(string); ok && err != "" {
			msg = err
		} else if err, ok := recovered.(error); ok && err != nil {
			msg = err.Error()
		}
		log.Printf("panic recovered: %v", recovered)
		// Avoid double-write: only send JSON error body.
		if !c.Writer.Written() {
			utils.SendError(c, http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", msg)
		}
		c.Abort()
	}))

	server.Use(ErrorHandler())
}

func main() {
	mode := os.Getenv("GIN_MODE")
	if mode != "" {
		gin.SetMode(mode)
	}

	defer mongoclient.Disconnect(ctx)
	defer sentry.Flush(2 * time.Second)
	defer utils.ClosePostHog()

	server.GET("/health", func(c *gin.Context) {
		utils.Success(c, http.StatusOK, "UP", nil)
	})

	server.GET("/health/debug-sentry", middleware.InternalOrAuthRequired(), middleware.InternalOrAdminRequired(), func(c *gin.Context) {
		err := errors.New("Go Sentry test error")
		sentry.CaptureException(err)
		panic("Go Sentry panic test")
	})

	basepath := server.Group("/v1")
	apibasepath := server.Group("/api/v1")
	rootbasepath := server.Group("")

	controllers.RegisterQuizRoutes(
		basepath,
		qc,
		qsc,
	)
	controllers.RegisterQuizRoutes(
		apibasepath,
		qc,
		qsc,
	)
	controllers.RegisterQuizRoutes(
		rootbasepath,
		qc,
		qsc,
	)

	v2path := server.Group("/v2")
	controllers.RegisterQuizSessionV2Routes(v2path, qs)
	controllers.RegisterLiveQuizV2Routes(v2path, qc)

	// Platform configuration routes
	controllers.RegisterConfigRoutes(basepath)
	controllers.RegisterConfigRoutes(apibasepath)
	controllers.RegisterConfigRoutes(rootbasepath)

	// Register REST routes for the streaming proxy (auth required — same tokens as Nest)
	controllers.RegisterStreamRoutes(basepath)

	// Payment Routes
	paymentControllers.RegisterPaymentRoutes(basepath, paymentCtrl)
	paymentControllers.RegisterPaymentRoutes(apibasepath, paymentCtrl)
	paymentControllers.RegisterPaymentRoutes(rootbasepath, paymentCtrl)

	// Ledger Routes
	controllers.RegisterLedgerRoutes(basepath, ledgerCtrl)
	controllers.RegisterLedgerRoutes(apibasepath, ledgerCtrl)

	// Ads Routes (v2 primary)
	controllers.RegisterAdsRoutes(v2path, adsCtrl)
	apiv2path := server.Group("/api/v2")
	controllers.RegisterAdsRoutes(apiv2path, adsCtrl)
	controllers.RegisterAdsRoutes(basepath, adsCtrl)
	controllers.RegisterAdsRoutes(apibasepath, adsCtrl)
	controllers.RegisterAdsRoutes(rootbasepath, adsCtrl)

	// WebSocket Streaming Route (token via Authorization header or ?token=)
	basepath.GET("/streams/ws", middleware.AuthRequired(), controllers.StreamWebSocket)

	port := os.Getenv("PORT")
	if port == "" {
		port = "7190"
	}

	log.Fatal(server.Run(":" + port))
}
