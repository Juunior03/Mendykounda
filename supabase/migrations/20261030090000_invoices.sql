-- =========================================================
-- Factures : un numéro de facture est attribué à chaque commande au moment
-- où elle passe « Payée » (Wave, encaissement à la livraison ou « Marquer
-- comme payée »). Le client télécharge ensuite sa facture depuis
-- « Mes commandes ».
--
-- - Numérotation continue par année, sans trou : MK-2026-00001, 00002…
--   (compteur verrouillé pendant l'attribution, pas une séquence).
-- - Un numéro attribué ne change plus jamais, même si la commande est
--   annulée ou remboursée ensuite.
-- - Les commandes déjà payées reçoivent un numéro, dans l'ordre de paiement.
-- - farm_settings.invoice_tax_note : mention fiscale imprimée sur les
--   factures (ex. régime fiscal), modifiable dans Admin › Pages légales.
-- =========================================================

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS invoice_number text UNIQUE,
  ADD COLUMN IF NOT EXISTS invoice_issued_at timestamptz;

ALTER TABLE public.farm_settings
  ADD COLUMN IF NOT EXISTS invoice_tax_note text;
ALTER TABLE public.farm_settings DROP CONSTRAINT IF EXISTS farm_settings_invoice_note_length;
ALTER TABLE public.farm_settings ADD CONSTRAINT farm_settings_invoice_note_length
  CHECK (coalesce(length(invoice_tax_note), 0) <= 300);

CREATE TABLE IF NOT EXISTS public.invoice_counters (
  year integer PRIMARY KEY,
  last_number integer NOT NULL DEFAULT 0
);
ALTER TABLE public.invoice_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.invoice_counters FROM anon, authenticated;

-- Prochain numéro de l'année (la ligne du compteur reste verrouillée jusqu'à
-- la fin de la transaction : deux paiements simultanés ne peuvent pas
-- recevoir le même numéro).
CREATE OR REPLACE FUNCTION public.next_invoice_number(_at timestamptz)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _year integer := extract(year FROM _at AT TIME ZONE 'Africa/Dakar')::integer;
  _n integer;
BEGIN
  INSERT INTO invoice_counters (year, last_number) VALUES (_year, 1)
  ON CONFLICT (year) DO UPDATE SET last_number = invoice_counters.last_number + 1
  RETURNING last_number INTO _n;
  RETURN format('MK-%s-%s', _year, lpad(_n::text, 5, '0'));
END;
$$;
REVOKE EXECUTE ON FUNCTION public.next_invoice_number(timestamptz) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.orders_assign_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Un numéro attribué est définitif.
  IF TG_OP = 'UPDATE' AND OLD.invoice_number IS NOT NULL THEN
    NEW.invoice_number := OLD.invoice_number;
    NEW.invoice_issued_at := OLD.invoice_issued_at;
  -- Commande payée sans facture : numéro suivant (jamais un numéro fourni).
  ELSIF NEW.payment_status = 'paid' THEN
    NEW.invoice_issued_at := coalesce(NEW.paid_at, now());
    NEW.invoice_number := next_invoice_number(NEW.invoice_issued_at);
  ELSE
    NEW.invoice_number := NULL;
    NEW.invoice_issued_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.orders_assign_invoice() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS orders_assign_invoice ON public.orders;
CREATE TRIGGER orders_assign_invoice
  BEFORE INSERT OR UPDATE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_assign_invoice();

-- Commandes déjà payées : numéros dans l'ordre de paiement (le déclencheur
-- attribue le numéro à chaque mise à jour).
DO $$
DECLARE
  _id uuid;
BEGIN
  FOR _id IN
    SELECT id FROM public.orders
    WHERE payment_status = 'paid' AND invoice_number IS NULL
    ORDER BY coalesce(paid_at, updated_at, created_at), created_at
  LOOP
    UPDATE public.orders SET paid_at = coalesce(paid_at, updated_at) WHERE id = _id;
  END LOOP;
END;
$$;
