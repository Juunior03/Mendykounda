/**
 * Notifications de commande envoyées par l'Edge Function order-notify.
 * Ne bloquent jamais le parcours : au pire, aucun message n'est envoyé.
 * Le serveur garantit un seul envoi par commande (ou par changement de statut).
 */
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";

/** Confirmations (e-mail + SMS) juste après la commande. */
export async function notifyOrderPlaced(orderId: string, timeoutMs = 4000): Promise<void> {
  const call = supabase.functions
    .invoke("order-notify", { body: { order_id: orderId } })
    .then(({ error }) => {
      if (error) console.warn("[notifications] envoi impossible :", error.message);
    })
    .catch((err) => console.warn("[notifications] envoi impossible :", err));
  await Promise.race([call, new Promise((r) => setTimeout(r, timeoutMs))]);
}

/** Statuts qui déclenchent un e-mail de suivi au client. */
const STATUS_EMAILS = new Set(["shipped", "delivered", "cancelled"]);

/**
 * E-mail de suivi au client (« En livraison », « Livrée », « Annulée »),
 * à appeler après un changement de statut réussi : par l'admin, ou par le
 * client qui vient d'annuler (confirmation + alerte à la ferme).
 */
export async function notifyCustomerOfStatus(
  orderId: string,
  status: string | undefined,
  sentMessage = "Client prévenu par e-mail",
) {
  if (!status || !STATUS_EMAILS.has(status)) return;
  try {
    const { data, error } = await supabase.functions.invoke<{ email?: string }>("order-notify", {
      body: { order_id: orderId, kind: status },
    });
    if (error) throw error;
    if (data?.email === "sent") toast.success(sentMessage);
    if (data?.email === "failed") toast.warning("L'e-mail au client n'a pas pu partir");
  } catch (err) {
    console.warn("[notifications] e-mail de suivi impossible :", err);
  }
}
