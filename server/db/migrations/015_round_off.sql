-- Round-off account per OU (Mitesh 21-Nov: 622319 PAISE ROUNDING is correct), company segment per OU.
UPDATE setting SET value = '{"722":"11.622319.0000.0000.000.000.00.0000.000","102":"12.622319.0000.0000.000.000.00.0000.000","1193":"13.622319.0000.0000.000.000.00.0000.000","1499":"14.622319.0000.0000.000.000.00.0000.000","1801":"21.622319.0000.0000.000.000.00.0000.000"}'::jsonb,
       updated_at = now()
 WHERE key = 'invoice_round_off_account' AND value = '{}'::jsonb;
