-- Plan único comercial: Estándar.
-- Idempotente: si la fila ya existe (creada desde el panel admin), no la sobrescribe.

INSERT INTO "Plan" (
  "id", "productSKU", "name", "description", "type",
  "isDefault", "archived",
  "maxRestaurants", "maxZonesPerRestaurant", "maxTables", "maxTeamMembers",
  "whatsappFeatures", "googleReserveIntegration", "multipleMenu", "prioritySupport",
  "postVisitFeedback", "activitiesModule",
  "comingSoon", "comingSoonLabel",
  "priceCLP", "priceUSD", "priceEUR",
  "billingFrequency", "billingFrequencyType",
  "freeTrialLength", "freeTrialLengthUnit",
  "createdAt", "updatedAt"
) VALUES (
  'plan_estandar_seed', 'plan-estandar', 'Estándar', '1 local con agenda completa para tu operación diaria', 'restaurant',
  true, false,
  1, 30, 300, 5,
  false, true, true, false,
  true, false,
  false, NULL,
  39990, 44.99, 41.99,
  1, 'months',
  14, 'days',
  NOW(), NOW()
)
ON CONFLICT ("productSKU") DO NOTHING;

-- Los tres planes históricos dejan de ser públicos y quedan archivados.
-- Las suscripciones existentes los siguen usando vía Subscription.planId.
UPDATE "Plan"
SET "isDefault" = false,
    "archived" = true,
    "updatedAt" = NOW()
WHERE "productSKU" IN ('plan-basico', 'plan-profesional', 'plan-premium');
