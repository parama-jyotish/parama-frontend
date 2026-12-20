import type { Metadata } from "next";
import AnnualClient from "./AnnualClient";

export const metadata: Metadata = {
  title: "お申し込みフォーム | Parama",
  robots: { index: false },
};

/** /annual — 年間鑑定（STORES 購入者向け）の申込フォーム。 */
export default function AnnualPage() {
  return <AnnualClient />;
}
