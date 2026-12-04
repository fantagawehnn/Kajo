alter table public.garmin_personal_credentials
  add column if not exists encrypted_access_token text,
  add column if not exists access_token_iv text,
  add column if not exists access_token_expires_at timestamptz;
