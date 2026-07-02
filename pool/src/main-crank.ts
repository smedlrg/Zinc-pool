import { startCrank } from "./crank.js";

startCrank().catch((err) => {
  console.error("Fatal crank error:", err);
  process.exit(1);
});
