-- 030: the Product list shows only the 21 products in use (Mitesh 24-Nov 14:59, yellow rows of TC-INV-06.xlsx sheet 0a).
-- Other DK_PRODUCT values stay loaded from Oracle but disabled, so pickers and account checks refuse them.
INSERT INTO setting(key, value, description) VALUES ('gl_product_allowed',
  '["0000","1011","1101","1201","1311","1321","1411","1511","1711","1811","1911","2011","3011","3511","3512","3513","3521","3711","4011","9914","9951"]',
  'Products offered in the Product list and accepted in accounts (Mitesh 24-Nov). Empty list = every Oracle product. Applied again after each Lists of values refresh.')
ON CONFLICT (key) DO NOTHING;

UPDATE lov_value SET enabled = (code IN ('0000','1011','1101','1201','1311','1321','1411','1511','1711','1811','1911',
                                         '2011','3011','3511','3512','3513','3521','3711','4011','9914','9951'))
 WHERE set_code = 'gl_product';
