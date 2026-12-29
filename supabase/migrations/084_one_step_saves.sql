-- Each save runs in one transaction, so a failure part way leaves nothing half done.
-- Both run as the caller, so the tables' own access rules still apply.
BEGIN;

CREATE OR REPLACE FUNCTION public.save_contact_custom_values(p_contact_id UUID, p_values JSONB)
RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  DELETE FROM contact_custom_values WHERE contact_id = p_contact_id;
  INSERT INTO contact_custom_values (contact_id, custom_field_id, value)
    SELECT p_contact_id, key::uuid, value FROM jsonb_each_text(p_values);
END $$;
REVOKE ALL ON FUNCTION public.save_contact_custom_values(UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_contact_custom_values(UUID, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.create_pipeline(p_account_id UUID, p_name TEXT, p_stages JSONB)
RETURNS pipelines LANGUAGE plpgsql SET search_path = public AS $$
DECLARE created pipelines;
BEGIN
  INSERT INTO pipelines (user_id, account_id, name) VALUES (auth.uid(), p_account_id, p_name)
    RETURNING * INTO created;
  INSERT INTO pipeline_stages (pipeline_id, name, color, position)
    SELECT created.id, s->>'name', s->>'color', (s->>'position')::int FROM jsonb_array_elements(p_stages) s;
  RETURN created;
END $$;
REVOKE ALL ON FUNCTION public.create_pipeline(UUID, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_pipeline(UUID, TEXT, JSONB) TO authenticated, service_role;

COMMIT;
