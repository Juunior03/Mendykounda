-- =========================================================
-- E-mails de suivi de commande : « En livraison », « Livrée », « Annulée ».
--
-- Envoyés par l'Edge Function order-notify quand l'équipe de la ferme fait
-- avancer une commande dans l'admin. Cette table garantit un seul e-mail par
-- changement de statut : la clé comprend la date du passage (shipped_at,
-- delivered_at ou cancelled_at). Un double clic n'envoie donc qu'un e-mail,
-- mais une nouvelle tentative de livraison après un échec en renvoie un.
-- Accès réservé au serveur (aucune règle d'accès pour les clients).
-- =========================================================

CREATE TABLE IF NOT EXISTS public.order_notifications (
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('shipped', 'delivered', 'cancelled')),
  event_at timestamptz NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, kind, event_at)
);
ALTER TABLE public.order_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_notifications FROM anon, authenticated;
