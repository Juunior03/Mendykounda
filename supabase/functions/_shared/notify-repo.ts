/**
 * Accès base pour les notifications (clé service_role, côté serveur uniquement).
 */
import { adminClient } from "./orders-repo.ts";
import type { Channel, NotifyOrder, NotifyRepo } from "./notify.ts";

const COLUMN: Record<Channel, string> = {
  email: "confirmation_email_sent_at",
  sms: "confirmation_sms_sent_at",
};

export function notifyRepo(): NotifyRepo {
  const db = adminClient();
  return {
    async getOrder(id) {
      const { data, error } = await db
        .from("orders")
        .select(
          "id, user_id, created_at, total_amount, delivery_fee, status, payment_method, payment_status, shipping_full_name, shipping_phone, shipping_address, shipping_city, notes, shipped_at, delivered_at, cancelled_at, cancel_reason, cancelled_by, order_items(product_name, quantity, unit_price, sold_by_weight, actual_quantity, products(unit))",
        )
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const { order_items, ...order } = data as Omit<NotifyOrder, "items"> & {
        order_items: (NotifyOrder["items"][number] & { products?: { unit?: string } | null })[];
      };
      const items = (order_items ?? []).map(({ products, ...it }) => ({
        ...it,
        unit: products?.unit ?? null,
      }));
      return { ...order, items };
    },
    async getFarm() {
      const { data } = await db
        .from("farm_settings")
        .select("name, location, phone")
        .eq("id", 1)
        .maybeSingle();
      return data ?? null;
    },
    async getUserEmail(userId) {
      const { data, error } = await db.auth.admin.getUserById(userId);
      if (error) throw error;
      return data.user?.email ?? null;
    },
    async claim(orderId, channel) {
      const { data, error } = await db
        .from("orders")
        .update({ [COLUMN[channel]]: new Date().toISOString() })
        .eq("id", orderId)
        .is(COLUMN[channel], null)
        .select("id");
      if (error) throw error;
      return (data ?? []).length > 0;
    },
    async release(orderId, channel) {
      const { error } = await db
        .from("orders")
        .update({ [COLUMN[channel]]: null })
        .eq("id", orderId);
      if (error) throw error;
    },
    async isAdmin(userId) {
      const { data, error } = await db
        .from("user_roles")
        .select("user_id")
        .eq("user_id", userId)
        .eq("role", "admin")
        .maybeSingle();
      if (error) throw error;
      return !!data;
    },
    async claimStatus(orderId, kind, eventAt) {
      // Clé primaire (commande, type, date du passage) : le 2e envoi est ignoré.
      const { data, error } = await db
        .from("order_notifications")
        .upsert(
          { order_id: orderId, kind, event_at: eventAt },
          { onConflict: "order_id,kind,event_at", ignoreDuplicates: true },
        )
        .select("order_id");
      if (error) throw error;
      return (data ?? []).length > 0;
    },
    async releaseStatus(orderId, kind, eventAt) {
      const { error } = await db
        .from("order_notifications")
        .delete()
        .eq("order_id", orderId)
        .eq("kind", kind)
        .eq("event_at", eventAt);
      if (error) throw error;
    },
  };
}
