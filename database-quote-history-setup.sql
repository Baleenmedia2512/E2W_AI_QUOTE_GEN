-- Quote history (data only — no PDF storage)
-- Run this on your MySQL DB before using History in the app.

CREATE TABLE IF NOT EXISTS quote_history (
  id             CHAR(36)       NOT NULL PRIMARY KEY,
  user_id        VARCHAR(64)    NOT NULL,
  quote_number   VARCHAR(64)    NOT NULL,
  client_name    VARCHAR(255)   NULL,
  client_company VARCHAR(255)   NULL,
  subtotal       DECIMAL(14, 2) NOT NULL DEFAULT 0,
  gst_amount     DECIMAL(14, 2) NOT NULL DEFAULT 0,
  total          DECIMAL(14, 2) NOT NULL DEFAULT 0,
  quote_data     JSON           NOT NULL,
  created_at     DATETIME(3)    NOT NULL,
  updated_at     DATETIME(3)    NOT NULL,
  deleted_at     DATETIME(3)    NULL,
  INDEX idx_quote_history_user_created (user_id, created_at),
  INDEX idx_quote_history_user_deleted (user_id, deleted_at),
  INDEX idx_quote_history_quote_number (quote_number)
);