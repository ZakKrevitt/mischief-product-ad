/** Starts the review page: npm run dev, then open the printed address. */
import { createApp } from "./server.ts";

const port = Number(process.env.PORT ?? 5176);
const { server } = createApp();
server.listen(port, "127.0.0.1", () => console.log(`mischief-product-ad review page: http://localhost:${port}`));
