-- CreateTable
CREATE TABLE "Tagline" (
    "id" SERIAL NOT NULL,
    "text" TEXT NOT NULL,
    "updatedById" INTEGER,
    "updatedByUsername" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Tagline_pkey" PRIMARY KEY ("id")
);
