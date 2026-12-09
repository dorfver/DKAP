-- v43n (Mitesh 25-Nov 19:53, decision L2): the LCM expense type of a freight / C&F bill picks the approval matrix row.
-- LCM expense type -> matrix "Type of Expenses" (Wowtruck matrix files, Testing Data\Case-4). Edit in Masters › Settings;
-- a type not listed here matches a matrix type of the same name. FOR MITESH TO CONFIRM: factory -> origin port.
INSERT INTO setting(key, value, description) VALUES
 ('lcm_matrix_map', '{
   "Transportation from Factory to Domestice Customer": ["FREIGHT-OUTWARD", "Freight Outward"],
   "Transportation from Factory to Origin Port": ["Freight Export"],
   "Export Freight from Origin Port to Destination Port": ["Freight Export"],
   "C&F Charges at Origin Port": ["Export C & F Charges"]
 }', 'LCM expense type (Oracle DK_LCM_OUTWARD_EXP_ADD_DTL) -> approval matrix expense type(s); used when several matrix rows fit a freight / C&F bill')
ON CONFLICT (key) DO NOTHING;
