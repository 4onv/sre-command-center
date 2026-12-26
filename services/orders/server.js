"use strict";
/** Orders microservice — create/list orders. Port 8081 (env PORT). */
const { createService } = require("../shared/service");

const orders = new Map();
let seq = 0;

const svc = createService({
  name: "orders",
  port: Number(process.env.PORT) || 8081,
  routes: [
    {
      method: "POST", pattern: /^\/orders$/, label: "POST /orders",
      handler: ({ body }) => {
        const id = `ord-${++seq}`;
        const order = {
          id, sku: body.sku || "SKU-100", qty: Number(body.qty) || 1,
          customer: body.customer || "guest", status: "created",
          createdAt: new Date().toISOString(),
        };
        orders.set(id, order);
        return { status: 201, json: order };
      },
    },
    {
      method: "GET", pattern: /^\/orders$/, label: "GET /orders",
      handler: () => ({ status: 200, json: { orders: [...orders.values()] } }),
    },
    {
      method: "GET", pattern: /^\/orders\/(?<id>[\w-]+)$/, label: "GET /orders/:id",
      handler: ({ params }) => {
        const order = orders.get(params.id);
        return order
          ? { status: 200, json: order }
          : { status: 404, json: { error: "order_not_found", id: params.id } };
      },
    },
  ],
});

if (require.main === module) svc.listen();
module.exports = svc;
