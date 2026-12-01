import { NextResponse } from "next/server";
import { estimateSwapGas, getDexPools, getDexSim, getRpcEnvName, getSwapQuote, isDexChainSupported, isDexRpcReady } from "@/lib/dex-pools";
import type { SwapGasResponse, SwapQuoteRequest, SwapQuoteResponse } from "@/lib/dex-swap-types";
import { isValidDexAddress, type DexPoolsResponse, type DexSimResponse } from "@/lib/dex-pools-types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

function reply(body: DexPoolsResponse | DexSimResponse | SwapQuoteResponse | SwapGasResponse, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  let body: {
    chain?: unknown;
    contract?: unknown;
    sizeUsd?: unknown;
    hintUsd?: unknown;
    force?: unknown;
    fresh?: unknown;
    detail?: unknown;
    quick?: unknown;
    background?: unknown;
    mode?: unknown;
    side?: unknown;
    amountUsd?: unknown;
    amount?: unknown;
    amountUnit?: unknown;
    swap?: unknown;
    gas?: unknown;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return reply({ ok: false, code: "bad-request", error: "Body JSON tidak valid" }, 400);
  }
  // Swap (read-only): quote + allowance/saldo, dan estimasi gas. Tidak ada tanda tangan di server.
  if (body.mode === "swapquote" || body.mode === "swapgas") {
    try {
      if (body.mode === "swapquote") {
        const quote = await getSwapQuote(body.swap as SwapQuoteRequest);
        return reply({ ok: true, quote });
      }
      const g = body.gas as { chain: string; from: string; to: string; data: string };
      const { gas, gasPriceWei } = await estimateSwapGas(g);
      return reply({ ok: true, gas, gasPriceWei });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply({ ok: false, error: message.slice(0, 240) });
    }
  }
  const chain = typeof body.chain === "string" ? body.chain.trim().toUpperCase() : "";
  const contract = typeof body.contract === "string" ? body.contract.trim() : "";
  if (!isDexChainSupported(chain)) {
    return reply({ ok: false, code: "unsupported-chain", error: `Chain ${chain || "?"} belum didukung` });
  }
  if (!isValidDexAddress(chain, contract)) {
    return reply({ ok: false, code: "bad-request", error: "Alamat kontrak tidak valid untuk chain ini" }, 400);
  }
  if (!isDexRpcReady(chain)) {
    return reply({ ok: false, code: "no-rpc", error: `${getRpcEnvName(chain)} belum diisi di .env` });
  }
  const sizeRaw = Number(body.sizeUsd);
  const sizeUsd = Number.isFinite(sizeRaw) && sizeRaw > 0 ? Math.min(sizeRaw, 10_000_000) : 100;
  const hintRaw = Number(body.hintUsd);
  const hintUsd = Number.isFinite(hintRaw) && hintRaw > 0 ? hintRaw : null;
  if (body.mode === "sim") {
    // Simulasi on-demand: side buy/sell + amount. Jual boleh amountUnit token (jumlah token, bukan USD).
    const side = body.side === "buy" ? "buy" : body.side === "sell" ? "sell" : null;
    const unit = side === "sell" && body.amountUnit === "token" ? "token" : "usd";
    const amountSource = body.amount ?? body.amountUsd;
    const amountStr = typeof amountSource === "string" ? amountSource.trim().replace(",", ".") : undefined;
    const amountRaw = Number(amountStr ?? amountSource);
    if (!side || !Number.isFinite(amountRaw) || amountRaw <= 0) {
      return reply({ ok: false, code: "bad-request", error: "side (buy/sell) dan amount > 0 wajib" }, 400);
    }
    const amount = Math.min(amountRaw, 10_000_000);
    try {
      const { sim, cached } = await getDexSim(chain, contract, side, amount, {
        sizeUsd,
        hintUsd,
        amountUnit: unit,
        amountStr: unit === "token" ? (amountStr ?? String(amount)) : undefined,
      });
      return reply({ ok: true, sim, cached });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply({ ok: false, code: "error", error: message.slice(0, 240) });
    }
  }
  try {
    const { result, cached, trace } = await getDexPools(chain, contract, {
      sizeUsd,
      hintUsd,
      force: body.force === true,
      fresh: body.fresh === true || body.fresh === 1 || body.fresh === "1",
      detail: body.detail === true,
      quick: body.quick === true,
      background: body.background === true,
    });
    return reply({ ok: true, result, cached, trace });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return reply({ ok: false, code: "error", error: message.slice(0, 240) });
  }
}
