"use strict";
/** Inventory microservice — stock lookup/reserve. Port 8083 (env PORT). */
const { createService } = require("../shared/service");

const stock = new Map([
  ["SKU-100", 250], ["SKU-200", 120], ["SKU-300", 40], ["SKU-400", 0],
]);

const svc = createService({
  name: "inventory",
  port: Number(process.env.PORT) || 8083,
  routes: [
    {
      method: "GET", pattern: /^\/inventory$/, label: "GET /inventory",
      handler: () => ({
        status: 200,
        json: { items: [...stock.entries()].map(([sku, qty]) => ({ sku, qty })) },
      }),
    },
    {
      method: "GET", pattern: /^\/inventory\/(?<sku>[\w-]+)$/, label: "GET /inventory/:sku",
      handler: ({ params }) => {
        if (!stock.has(params.sku)) return { status: 404, json: { error: "sku_not_found", sku: params.sku } };
        return { status: 200, json: { sku: params.sku, qty: stock.get(params.sku) } };
      },
    },
    {
      method: "POST", pattern: /^\/inventory\/(?<sku>[\w-]+)\/reserve$/, label: "POST /inventory/:sku/reserve",
      handler: ({ params, body }) => {
        if (!stock.has(params.sku)) return { status: 404, json: { error: "sku_not_found", sku: params.sku } };
        const qty = Number(body.qty) || 1;
        const available = stock.get(params.sku);
        if (available < qty) return { status: 409, json: { error: "insufficient_stock", sku: params.sku, available } };
        stock.set(params.sku, available - qty);
        return { status: 200, json: { sku: params.sku, reserved: qty, remaining: available - qty } };
      },
    },
  ],
});

if (require.main === module) svc.listen();
module.exports = svc;
