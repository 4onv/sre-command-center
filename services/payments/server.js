"use strict";
/** Payments microservice — charge/refund. Port 8082 (env PORT). */
const { createService } = require("../shared/service");

const payments = new Map();
let seq = 0;

const svc = createService({
  name: "payments",
  port: Number(process.env.PORT) || 8082,
  routes: [
    {
      method: "POST", pattern: /^\/payments$/, label: "POST /payments",
      handler: ({ body }) => {
        const amount = Number(body.amount);
        if (!amount || amount <= 0) {
          return { status: 400, json: { error: "amount_required_positive" } };
        }
        const id = `pay-${++seq}`;
        const payment = {
          id, orderId: body.orderId || null, amount,
          currency: body.currency || "INR", status: "charged",
          createdAt: new Date().toISOString(),
        };
        payments.set(id, payment);
        return { status: 201, json: payment };
      },
    },
    {
      method: "GET", pattern: /^\/payments$/, label: "GET /payments",
      handler: () => ({ status: 200, json: { payments: [...payments.values()] } }),
    },
    {
      method: "POST", pattern: /^\/payments\/(?<id>[\w-]+)\/refund$/, label: "POST /payments/:id/refund",
      handler: ({ params }) => {
        const payment = payments.get(params.id);
        if (!payment) return { status: 404, json: { error: "payment_not_found", id: params.id } };
        payment.status = "refunded";
        return { status: 200, json: payment };
      },
    },
  ],
});

if (require.main === module) svc.listen();
module.exports = svc;
