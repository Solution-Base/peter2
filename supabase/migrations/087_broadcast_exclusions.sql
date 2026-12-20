-- Who a broadcast left out because of its "Exclude tags", saved when the
-- broadcast is created. Tag members and their numbers change later; this
-- keeps the list as it was, with the number each contact had then.
-- broadcasts.excluded_count is NULL for broadcasts created before this
-- (nothing was recorded), otherwise how many were left out.
-- No broadcast is sent, scheduled or resent by this migration.
CREATE TABLE IF NOT EXISTS public.broadcast_exclusions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  broadcast_id uuid NOT NULL REFERENCES public.broadcasts(id) ON DELETE CASCADE,
  -- The contact keeps its history if it is deleted later.
  contact_id uuid REFERENCES public.contacts(id) ON DELETE SET NULL,
  phone text NOT NULL,
  name text,
  -- The exclude tags this contact had when the broadcast was created.
  tag_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS broadcast_exclusions_broadcast_idx
  ON public.broadcast_exclusions (broadcast_id, name, id);

ALTER TABLE public.broadcast_exclusions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS broadcast_exclusions_select ON public.broadcast_exclusions;
CREATE POLICY broadcast_exclusions_select ON public.broadcast_exclusions FOR SELECT USING (
  EXISTS (SELECT 1 FROM public.broadcasts b
    WHERE b.id = broadcast_exclusions.broadcast_id AND public.is_account_member(b.account_id))
);
-- Written once, by the wizard that creates the broadcast; never edited.
DROP POLICY IF EXISTS broadcast_exclusions_insert ON public.broadcast_exclusions;
CREATE POLICY broadcast_exclusions_insert ON public.broadcast_exclusions FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM public.broadcasts b
    WHERE b.id = broadcast_exclusions.broadcast_id AND public.is_account_member(b.account_id, 'agent'))
);

GRANT SELECT, INSERT ON public.broadcast_exclusions TO authenticated;

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS excluded_count integer;

COMMENT ON COLUMN public.broadcasts.excluded_count IS
  'How many contacts the exclude tags left out when the broadcast was created; the list is in broadcast_exclusions. NULL: not recorded (created before migration 087).';
