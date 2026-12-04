package controllers

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"quiz.superfan.com/apis/middleware"
	"quiz.superfan.com/apis/models"
	"quiz.superfan.com/apis/services"
	"quiz.superfan.com/apis/utils"
)

func RegisterConfigRoutes(rg *gin.RouterGroup) {
	config := rg.Group("/config")
	config.Use(middleware.InternalOrAuthRequired())
	{
		config.GET("/conversion-rate", func(ctx *gin.Context) {
			utils.Success(ctx, http.StatusOK, "Conversion rate fetched", models.ConversionRate{
				PointsPerNaira: services.GetPointsToNairaRate(),
			})
		})
	}
}
