import type { PaymentProvider } from "./types";

// Manual transfers: the owner sees the instructions, pays, uploads the receipt; a super admin approves
// (admin_approve_payment). There is no webhook, and a refund is a transfer the admin makes by hand.
export const manualProvider: PaymentProvider = {
  id: "manual",
  async createCharge(input) {
    return { kind: "instructions", instructions: input.instructions };
  },
  async verifyWebhook() {
    return null;
  },
  async refund() {
    return { kind: "manual" };
  },
};
