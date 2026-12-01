/**
 * Official USD stablecoin quotes used as DEX "bases".
 * Addresses are from issuer documentation only (Paxos, Ethena, Sky, First Digital,
 * World Liberty Financial, Ripple, Circle/Tether already in-chain configs, etc.).
 * Tokens without an official mint/contract on a chain are omitted (no RLUSD/DAI on Solana).
 */
export type DexBaseToken = { symbol: string; address: string; decimals: number; stable: boolean };

/** Already in-chain as WETH/WBNB/WPOL/USDC/USDT/DAI(ETH)/BUSD; this file lists the additions. */

// ----- Solana (mint addresses) -----
// PYUSD: docs.paxos.com/guides/stablecoin/pyusd/mainnet
// USDG: docs.paxos.com/guides/stablecoin/usdg/mainnet
// USD1: docs.worldlibertyfinancial.com/usd1-token/contract-addresses
// USDS: developers.skyeco.com/guides/skylink/usds-ethereum-solana-bridge
// CASH: docs.phantom.com/cash (mint published by CASH / usecash)
// JupUSD: developers.jup.ag/docs/jupusd
// FDUSD: firstdigitallabs.com/fdusd
export const SOL_STABLES: DexBaseToken[] = [
  { symbol: "USDC", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, stable: true },
  { symbol: "USDT", address: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, stable: true },
  { symbol: "PYUSD", address: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", decimals: 6, stable: true },
  { symbol: "USDG", address: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", decimals: 6, stable: true },
  { symbol: "USD1", address: "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", decimals: 6, stable: true },
  { symbol: "USDS", address: "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", decimals: 6, stable: true },
  { symbol: "CASH", address: "CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH", decimals: 6, stable: true },
  { symbol: "JupUSD", address: "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD", decimals: 6, stable: true },
  { symbol: "FDUSD", address: "9zNQRsGLjNKwCUU5Gq5LR8beUCPzQMVMqKAi3SSZh54u", decimals: 6, stable: true },
];

// ----- Ethereum -----
// PYUSD: docs.paxos.com/guides/stablecoin/pyusd/mainnet (6 decimals)
// USDe: docs.ethena.fi/technical-design/key-addresses (18)
// USDS: developers.skyeco.com (18)
// FDUSD: firstdigitallabs.com/fdusd (18)
// USD1: docs.worldlibertyfinancial.com (18)
// RLUSD: docs.ripple.com/products/stablecoin/overview/token-addresses (18)
// USDG: docs.paxos.com/guides/stablecoin/usdg/mainnet (6, Paxos standard)
export const ETH_STABLES: DexBaseToken[] = [
  { symbol: "PYUSD", address: "0x6c3ea9036406852006290770BEdFcAbA0e23A0e8", decimals: 6, stable: true },
  { symbol: "USDe", address: "0x4c9EDD5852cd905f086C759E8383e09bff1E68B3", decimals: 18, stable: true },
  { symbol: "USDS", address: "0xdC035D45d973E3EC169d2276DDab16f1e407384F", decimals: 18, stable: true },
  { symbol: "FDUSD", address: "0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409", decimals: 18, stable: true },
  { symbol: "USD1", address: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", decimals: 18, stable: true },
  { symbol: "RLUSD", address: "0x8292Bb45bf1Ee4d140127049757C2E0fF06317eD", decimals: 18, stable: true },
  { symbol: "USDG", address: "0xe343167631d89B6Ffc58B88d6b7fB0228795491D", decimals: 6, stable: true },
];

// ----- BSC -----
// FDUSD: firstdigitallabs.com/fdusd (same address as ETH, 18)
// USD1: docs.worldlibertyfinancial.com (same address as ETH, 18)
// DAI: Binance-Peg DAI Token (official Binance-pegged DAI on BNB Smart Chain)
export const BSC_STABLES: DexBaseToken[] = [
  { symbol: "FDUSD", address: "0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409", decimals: 18, stable: true },
  { symbol: "USD1", address: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", decimals: 18, stable: true },
  { symbol: "DAI", address: "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3", decimals: 18, stable: true },
];

// ----- Polygon -----
// Native USDC + USDC.e + USDT already in chain config.
// DAI: official PoS-bridged DAI (Maker / Polygon token lists)
// PYUSD: docs.paxos.com/guides/stablecoin/pyusd/mainnet
export const POLYGON_STABLES: DexBaseToken[] = [
  { symbol: "DAI", address: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", decimals: 18, stable: true },
  { symbol: "PYUSD", address: "0x99aF3EeA856556646C98c8B9b2548Fe815240750", decimals: 6, stable: true },
];

export function mergeBases(existing: DexBaseToken[], extras: DexBaseToken[]): DexBaseToken[] {
  const seen = new Set(existing.map((b) => b.address.toLowerCase()));
  const out = [...existing];
  for (const b of extras) {
    const key = b.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out;
}
