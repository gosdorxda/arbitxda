// Tailwind CSS v4 untuk build webpack (`next build --webpack` di VPS low-RAM).
// Jalur Turbopack (dev PC / `next build`) tetap memakai rule `@tailwindcss/turbopack`
// di next.config.ts — keduanya berdampingan.
export default {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};
