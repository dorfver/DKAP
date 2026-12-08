-- 19-Nov: 16043100 is an HSN (goods) code, as confirmed on 17-Nov (FSD open items); the first load marked it SAC.
UPDATE ineligible_hsn SET kind = 'HSN', updated_at = now() WHERE code = '16043100' AND kind = 'SAC';
