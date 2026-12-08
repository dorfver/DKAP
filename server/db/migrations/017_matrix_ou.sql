-- Mitesh 22-Nov: Ambernath and Filtra Thane are booked in the Taloja OU (722), not Filtra (1499).
UPDATE approval_matrix SET org_id = 722, updated_at = now()
 WHERE org_id = 1499 AND (source LIKE '%/ Ambernadh' OR source LIKE '%/ Filtra_Thane_new');
