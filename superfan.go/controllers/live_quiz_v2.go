package controllers

import (
	"github.com/gin-gonic/gin"
	"quiz.superfan.com/apis/middleware"
)

// RegisterLiveQuizV2Routes mounts live quiz content CRUD under /v2/quiz/live*.
func RegisterLiveQuizV2Routes(rg *gin.RouterGroup, qc *QuizController) {
	quizroute := rg.Group("/quiz")

	// Public live quiz reads (optional auth)
	publicReads := quizroute.Group("", middleware.OptionalAuth())
	publicReads.GET("/live", qc.GetAllLiveQuiz)
	publicReads.GET("/live/random/:number", qc.GetRandomLiveQuiz)
	publicReads.GET("/live/:id", qc.GetLiveQuiz)

	// Authenticated reads & answer submissions
	authed := quizroute.Group("", middleware.InternalOrAuthRequired())
	authed.GET("/live-answer/:id", qc.GetLiveQuizAnswerById)
	authed.POST("/live/:id/answer", qc.SubmitLiveQuizAnswer)
	authed.POST("/live-quiz-answer/:id", qc.SubmitLiveQuizAnswer)

	// Admin-only live quiz writes
	adminOnly := authed.Group("", middleware.InternalOrAdminRequired())
	adminOnly.POST("/live", qc.CreateLiveQuiz)
	adminOnly.PATCH("/live/:id", qc.UpdateLiveQuiz)
	adminOnly.PUT("/live/:id", qc.UpdateLiveQuiz)
	adminOnly.DELETE("/live/:id", qc.DeleteLiveQuiz)
	adminOnly.PATCH("/live/:id/custom-countdown-label", qc.UpdateLiveQuizCustomCountdownLabel)
	adminOnly.DELETE("/live/:id/custom-countdown-label", qc.DeleteLiveQuizCustomCountdownLabel)
	adminOnly.POST("/live/:id/custom-countdown-labels", qc.CreateLiveQuizCustomCountdownLabel)
	adminOnly.PATCH("/live/:id/custom-countdown-labels/:labelId", qc.UpdateLiveQuizCustomCountdownLabelByID)
	adminOnly.DELETE("/live/:id/custom-countdown-labels/:labelId", qc.DeleteLiveQuizCustomCountdownLabelByID)
}
