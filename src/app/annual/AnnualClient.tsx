"use client";

/**
 * /annual — 年間鑑定の申込フォーム（STORES 購入者向け）
 *
 * /start の StartClient をコピーして削った実装（共通部品化はしない。重複は意図的）。
 * POST {NEXT_PUBLIC_API_URL}/api/annual-order の結果を同一 URL 内で受付完了表示に切り替える。
 *
 * 環境変数:
 *   NEXT_PUBLIC_API_URL            バックエンド（FastAPI）のベース URL
 *   NEXT_PUBLIC_TURNSTILE_SITE_KEY Turnstile サイトキー（未設定時は Cloudflare の開発用テストキー）
 *
 * ※ 入力画面・受付完了の文面は 2026-12-21 依頼者確定。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import LogoWordmark from "@/components/LogoWordmark";
import { CITIES } from "@/data/cities";
import {
  resolveBirthPlace,
  birthPlacePayload,
  municipalityLabel,
  type BirthPlaceResolution,
  type Municipality,
} from "@/lib/birth-place";

// ── 定数 ──────────────────────────────────────────────────
// 値はローカルの年間版（reading_prompt_annual.py の THEME_TITLES）と同じ5つ。表記と注釈は 2026-12-21 依頼者指定
// （relationships・self の注釈は、年間版の章の中身に合わせた Claude Code の案）
const THEMES = [
  { id: "career", label: "仕事・天職", note: "転職・起業・働き方・職場の関係" },
  { id: "partnership", label: "恋愛・結婚・パートナーシップ", note: "婚期・相手の傾向・関係性" },
  { id: "money", label: "お金との関わり方", note: "収入・資産・金銭感覚" },
  { id: "relationships", label: "人間関係", note: "家族・職場・友人など、身近な人との関係" },
  { id: "self", label: "自分を整える・学びと成長", note: "心の落ち着き・学び・成長の方向" },
] as const;

type ThemeId = (typeof THEMES)[number]["id"];

// STORES のオーダー番号はランダムな10桁の数字。数字以外は受け付けない（API と同じ規則）
const ORDER_NUMBER_PATTERN = /^[0-9]{10}$/;
/** 全角数字・前後の空白・先頭の # をそろえる（API の正規化と同じ） */
const normalizeOrderNumber = (value: string) =>
  value.normalize("NFKC").trim().replace(/^#/, "").trim();
const CALL_NAME_MAX = 50;
const CONCERN_MAX = 200;

// Cloudflare の常時成功するテストキー。本番キーは環境変数から差し込む（docs/22 STEP 2）。
const TURNSTILE_TEST_SITE_KEY = "1x00000000000000000000AA";
const TURNSTILE_SITE_KEY =
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || TURNSTILE_TEST_SITE_KEY;
const TURNSTILE_SCRIPT_ID = "cf-turnstile-script";
const TURNSTILE_SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

const CONTACT_EMAIL = "info@parama-jyotish.jp";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface TurnstileApi {
  render: (
    element: HTMLElement,
    options: {
      sitekey: string;
      callback: (token: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
    }
  ) => string;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

type PageState = "input" | "loading" | "done";
type FieldKey =
  | "order"
  | "name"
  | "email"
  | "emailConfirm"
  | "birth"
  | "time"
  | "place"
  | "theme"
  | "concern"
  | "agreed"
  | "turnstile";
type FieldErrors = Partial<Record<FieldKey, string>>;

// ── スタイル定数（/free/lagna と揃える） ──────────────────
const selectStyle: React.CSSProperties = {
  width: "100%",
  height: 44,
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "white",
  padding: "0 12px",
  fontSize: "0.875rem",
  color: "var(--c-teal-deep)",
  appearance: "auto",
};

const legendStyle: React.CSSProperties = {
  fontSize: "0.8125rem",
  color: "var(--c-teal-dark)",
  marginBottom: 10,
  fontWeight: 500,
};

const helpTextStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  color: "var(--c-teal-green)",
  lineHeight: 1.7,
  marginTop: 6,
};

const fieldErrorStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  color: "#b91c1c",
  marginTop: 6,
};

/** 出生地が確定したことの表示（「○○ として計算します」）。 */
const placeConfirmStyle: React.CSSProperties = {
  fontSize: "0.8125rem",
  color: "var(--c-teal)",
  lineHeight: 1.7,
  marginTop: 8,
};

// ── ヘルパー ──────────────────────────────────────────────
const FIELD_LABELS: Record<FieldKey, string> = {
  order: "STORES のオーダー番号",
  name: "お名前",
  email: "メールアドレス",
  emailConfirm: "メールアドレス（確認用）",
  birth: "生年月日",
  time: "出生時刻",
  place: "出生地",
  theme: "深掘りテーマ",
  concern: "いま気になっていること",
  agreed: "同意",
  turnstile: "認証",
};

const VALIDATION_FIELD_MAP: Record<string, FieldKey> = {
  order_number: "order",
  call_name: "name",
  email: "email",
  year: "birth",
  month: "birth",
  day: "birth",
  hour: "time",
  minute: "time",
  birth_place: "place",
  theme: "theme",
  concern: "concern",
  agreed: "agreed",
  turnstile_token: "turnstile",
};

/** FastAPI の 422 レスポンス（detail 配列）を項目別のインラインエラーに変換する。 */
function mapValidationErrors(detail: unknown): FieldErrors {
  const errors: FieldErrors = {};
  if (!Array.isArray(detail)) return errors;
  for (const item of detail) {
    const loc = (item as { loc?: unknown[] })?.loc;
    const name = Array.isArray(loc) ? String(loc[loc.length - 1]) : "";
    const key = VALIDATION_FIELD_MAP[name];
    if (key) errors[key] = `${FIELD_LABELS[key]}のご入力内容をご確認ください。`;
  }
  return errors;
}

/** コードポイント数（絵文字などを 1 字として数える）。 */
const countChars = (value: string) => [...value].length;

// ── ページ ────────────────────────────────────────────────
export default function AnnualClient() {
  const [orderNumber, setOrderNumber] = useState("");
  const [callName, setCallName] = useState("");
  const [email, setEmail] = useState("");
  const [emailConfirm, setEmailConfirm] = useState("");
  const [year, setYear] = useState("");
  const [month, setMonth] = useState("");
  const [day, setDay] = useState("");
  const [hour, setHour] = useState("");
  const [minute, setMinute] = useState("");

  const [birthPlace, setBirthPlace] = useState("");
  const [placeResolution, setPlaceResolution] = useState<BirthPlaceResolution | null>(null);
  const [selectedPlace, setSelectedPlace] = useState<Municipality | null>(null);
  // 出生地の現在値。handleSubmit の await 後は birthPlace が押した時点の値に固定されるため、
  // 「待っているあいだに書き換えられたか」はこちらで見る（onChange で同期している）。
  const birthPlaceRef = useRef("");
  // 送信の再入ガード。pageState は await を抜けるまで "input" のままなので state では防げない。
  const submitting = useRef(false);

  const [theme, setTheme] = useState<ThemeId | "">("");
  const [concern, setConcern] = useState("");
  const [agreed, setAgreed] = useState(false);
  // 匿名掲載の可否は任意。初期値はオフ
  const [testimonialOk, setTestimonialOk] = useState(false);

  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const turnstileRef = useRef<HTMLDivElement>(null);
  const turnstileWidgetId = useRef<string | null>(null);

  const [pageState, setPageState] = useState<PageState>("input");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<React.ReactNode>(null);

  const years = useMemo(() => {
    const arr = [];
    for (let y = 2026; y >= 1920; y--) arr.push(y);
    return arr;
  }, []);

  const months = Array.from({ length: 12 }, (_, i) => i + 1);
  const days = Array.from({ length: 31 }, (_, i) => i + 1);
  const hours = Array.from({ length: 24 }, (_, i) => i);
  const minutes = Array.from({ length: 60 }, (_, i) => i);
  const cityNames = Object.keys(CITIES);

  // Turnstile ウィジェット（入力画面にいる間だけ描画。再入力時は貼り直してトークンを取り直す）
  useEffect(() => {
    if (pageState !== "input") return;

    let cancelled = false;

    const renderWidget = () => {
      if (cancelled || !window.turnstile || !turnstileRef.current) return;
      if (turnstileWidgetId.current) return;
      turnstileWidgetId.current = window.turnstile.render(turnstileRef.current, {
        sitekey: TURNSTILE_SITE_KEY,
        callback: (token) => setTurnstileToken(token),
        "expired-callback": () => setTurnstileToken(null),
        "error-callback": () => setTurnstileToken(null),
      });
    };

    let script: HTMLScriptElement | null = null;
    if (window.turnstile) {
      renderWidget();
    } else {
      script = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null;
      if (!script) {
        script = document.createElement("script");
        script.id = TURNSTILE_SCRIPT_ID;
        script.src = TURNSTILE_SCRIPT_SRC;
        script.async = true;
        document.head.appendChild(script);
      }
      script.addEventListener("load", renderWidget);
    }

    return () => {
      cancelled = true;
      script?.removeEventListener("load", renderWidget);
      if (turnstileWidgetId.current && window.turnstile) {
        window.turnstile.remove(turnstileWidgetId.current);
      }
      turnstileWidgetId.current = null;
    };
  }, [pageState]);

  // 出生地の解決（入力が止まってから照合する。廃止された市区町村は必要になった時点で取りに行く）
  // 直前の解決結果は入力欄の onChange で捨てている（効果の中で同期的に setState しないため）
  useEffect(() => {
    const raw = birthPlace.trim();
    if (!raw) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      resolveBirthPlace(raw).then((resolution) => {
        if (!cancelled) setPlaceResolution(resolution);
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [birthPlace]);

  // 送信値（trim 後）で数え、API の 200 字判定とそろえる
  const concernLength = countChars(concern.trim());

  const isComplete =
    orderNumber.trim() !== "" &&
    callName.trim() !== "" &&
    email.trim() !== "" &&
    emailConfirm.trim() !== "" &&
    Boolean(year && month && day) &&
    hour !== "" &&
    minute !== "" &&
    birthPlace.trim() !== "" &&
    placeResolution !== null &&
    birthPlacePayload(placeResolution, selectedPlace) !== null &&
    theme !== "" &&
    concernLength <= CONCERN_MAX &&
    agreed &&
    turnstileToken !== null;

  function validate(place: BirthPlaceResolution | null): FieldErrors {
    const errors: FieldErrors = {};
    if (orderNumber.trim() === "") errors.order = "STORES のオーダー番号をご入力ください。";
    else if (!ORDER_NUMBER_PATTERN.test(normalizeOrderNumber(orderNumber)))
      errors.order = "オーダー番号は10桁の数字でご入力ください。";
    if (callName.trim() === "") errors.name = "お名前をご入力ください。";
    else if (countChars(callName.trim()) > CALL_NAME_MAX)
      errors.name = `お名前は${CALL_NAME_MAX}字以内でご入力ください。`;
    if (email.trim() === "") errors.email = "メールアドレスをご入力ください。";
    else if (!EMAIL_PATTERN.test(email.trim()))
      errors.email = "メールアドレスの形式をご確認ください。";
    if (emailConfirm.trim() === "") errors.emailConfirm = "確認用のメールアドレスをご入力ください。";
    else if (emailConfirm.trim() !== email.trim())
      errors.emailConfirm = "メールアドレスが一致しません。もう一度ご確認ください。";
    if (!year || !month || !day) errors.birth = "生年月日をお選びください。";
    if (hour === "" || minute === "") errors.time = "出生時刻（時・分）をお選びください。";

    if (birthPlace.trim() === "" || !place) errors.place = "出生地をご入力ください。";
    else if (place.kind === "ambiguous" && !selectedPlace)
      errors.place = "同じ名前の市区町村が複数あります。下からお選びください。";
    else if (place.kind === "unknown")
      errors.place =
        place.reason === "lookup-failed"
          ? "出生地を確認できませんでした。通信環境をご確認のうえ、再度お試しください。"
          : "この地名は見つかりませんでした。現在の市区町村名でお試しください（例：東京都西東京市、仙台市）。";

    if (theme === "") errors.theme = "深掘りテーマをひとつお選びください。";
    if (concernLength > CONCERN_MAX)
      errors.concern = `${CONCERN_MAX}字以内でご入力ください（現在${concernLength}字）。`;
    if (!agreed) errors.agreed = "免責事項・キャンセル規定への同意が必要です。";

    if (!turnstileToken)
      errors.turnstile =
        "認証が完了していません。少しお待ちいただくか、ページを再読み込みしてお試しください。";
    return errors;
  }

  async function handleSubmit() {
    // 出生地の解決を待っているあいだに押し直されても、二重に送らない
    if (submitting.current) return;
    submitting.current = true;

    try {
      setFormError(null);

      // 入力直後に押された場合はデバウンス待ちの解決がまだ無いので、ここで確定させる
      const submitted = birthPlace.trim();
      let place = placeResolution;
      if (!place && submitted) {
        const resolved = await resolveBirthPlace(submitted);
        // 廃止された市区町村の取得中に出生地が書き換えられていたら、古い入力の結果は捨てる。
        // 画面に出ている地名と違う場所で計算させないため。
        if (birthPlaceRef.current.trim() !== submitted) return;
        place = resolved;
        setPlaceResolution(place);
      }

      const errors = validate(place);
      setFieldErrors(errors);
      if (Object.keys(errors).length > 0) return;

      // validate を通っていれば必ず値が決まる
      const placePayload = birthPlacePayload(place!, selectedPlace)!;

      setPageState("loading");


      try {
        const apiUrl = process.env.NEXT_PUBLIC_API_URL;
        const response = await fetch(`${apiUrl}/api/annual-order`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            order_number: normalizeOrderNumber(orderNumber),
            call_name: callName.trim(),
            email: email.trim(),
            year: Number(year),
            month: Number(month),
            day: Number(day),
            hour: Number(hour),
            minute: Number(minute),
            // マスターで解決できたものは緯度経度も送る。辞書外は地名だけ（undefined は JSON から落ちる）
            birth_place: placePayload.birth_place,
            latitude: placePayload.latitude,
            longitude: placePayload.longitude,
            theme,
            concern: concern.trim() === "" ? null : concern.trim(),
            agreed,
            testimonial_ok: testimonialOk,
            turnstile_token: turnstileToken,
          }),
        });

        if (!response.ok) {
          const body = await response.json().catch(() => null);
          handleApiError(response.status, (body as { detail?: unknown })?.detail);
          return;
        }

        setPageState("done");
      } catch {
        setTurnstileToken(null); // トークンは使い切りのため、貼り直したウィジェットで取り直す
        setFormError(
          "通信に失敗しました。電波状況をご確認のうえ、時間をおいて再度お試しください。"
        );
        setPageState("input");
      }
    } finally {
      submitting.current = false;
    }
  }

  /** ステータス別のエラー表示（400/403/409/422/429/500）。入力画面へ戻す。 */
  function handleApiError(status: number, detail: unknown) {
    setTurnstileToken(null); // トークンは使い切りのため、貼り直したウィジェットで取り直す
    setPageState("input");

    if (status === 400) {
      setFieldErrors({
        place:
          "地名を認識できませんでした。市区町村までの表記でお試しください（例：東京都世田谷区、仙台市）。",
      });
      return;
    }
    if (status === 403) {
      setFormError("認証に失敗しました。再読み込みしてお試しください。");
      return;
    }
    if (status === 409) {
      setFormError(
        <>
          このオーダー番号のお申し込みは、すでに受け付けています。自動返信メールをご確認ください。
          <br />
          内容の訂正は{" "}
          <a href={`mailto:${CONTACT_EMAIL}`} style={{ textDecoration: "underline" }}>
            {CONTACT_EMAIL}
          </a>{" "}
          までご連絡ください。
        </>
      );
      return;
    }

    if (status === 422) {
      const errors = mapValidationErrors(detail);
      if (Object.keys(errors).length > 0) setFieldErrors(errors);
      else setFormError("ご入力内容をご確認のうえ、再度お試しください。");
      return;
    }
    if (status === 429) {
      setFormError("送信が集中しています。時間をおいてお試しください。");
      return;
    }
    setFormError(
      <>
        エラーが発生しました。時間をおいて再度お試しください。
        <br />
        解決しない場合は{" "}
        <a href={`mailto:${CONTACT_EMAIL}`} style={{ textDecoration: "underline" }}>
          {CONTACT_EMAIL}
        </a>{" "}
        までご連絡ください。
      </>
    );
  }

  // ─── State: Loading ───────────────────────────────────
  if (pageState === "loading") {
    return (
      <>
        <Header variant="interior" />
        <main
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "var(--c-cream)",
            padding: "80px 24px",
          }}
        >
          <div style={{ textAlign: "center" }}>
            <div
              style={{
                display: "inline-block",
                width: 40,
                height: 40,
                border: "2px solid var(--c-teal)",
                borderTopColor: "transparent",
                borderRadius: "50%",
                animation: "spin 0.8s linear infinite",
                marginBottom: 24,
              }}
            />
            <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
            <p
              style={{
                fontFamily: "var(--font-shuei)",
                fontSize: "0.9375rem",
                color: "var(--c-teal)",
              }}
            >
              送信しています...
            </p>
          </div>
        </main>
        <Footer />
      </>
    );
  }

  // ─── State: Done（受付完了。出生情報・鑑定内容は表示しない） ───
  if (pageState === "done") {
    // 受付完了の文面（2026-12-21 依頼者確定）
    return (
      <>
        <Header variant="interior" />
        <main style={{ flex: 1, background: "var(--c-cream)" }}>
          <div style={{ maxWidth: 480, margin: "0 auto", padding: "72px 24px 96px" }}>
            <p
              style={{
                fontFamily: "var(--font-shuei)",
                fontSize: "1.25rem",
                fontWeight: 600,
                color: "var(--c-teal)",
                lineHeight: 1.8,
                textAlign: "center",
                marginBottom: 32,
              }}
            >
              ご入力を受け付けました
            </p>

            <div
              style={{
                border: "1px solid var(--c-sage)",
                borderRadius: 10,
                padding: "28px 24px",
                marginBottom: 32,
                background: "var(--c-cream-2)",
                fontSize: "0.875rem",
                color: "var(--c-teal)",
                lineHeight: 1.9,
              }}
            >
              <p style={{ marginBottom: 16 }}>
                いただいたメールアドレスに、自動返信メールをお送りしました。
                もし届かない場合には、迷惑メールフォルダをご確認ください。
                それでも見つからないときは{" "}
                <a href={`mailto:${CONTACT_EMAIL}`} style={{ textDecoration: "underline" }}>
                  {CONTACT_EMAIL}
                </a>{" "}
                までご連絡ください。
              </p>
              <p>
                出生情報を受け取ってから10日以内に、鑑定書（PDF）をメールでお届けします。
                12月30日〜1月3日は日数に含まれません（例：12月29日に受領の場合、お届けは1月13日）。
              </p>
            </div>

            <p style={{ ...helpTextStyle, textAlign: "center" }}>
              お問い合わせ：{" "}
              <a href={`mailto:${CONTACT_EMAIL}`} style={{ textDecoration: "underline" }}>
                {CONTACT_EMAIL}
              </a>
            </p>
          </div>
        </main>
        <Footer />
      </>
    );
  }

  // ─── State: Input Form ───────────────────────────────
  return (
    <>
      <Header variant="interior" />
      <main style={{ flex: 1, background: "var(--c-cream)" }}>
        <div style={{ maxWidth: 480, margin: "0 auto", padding: "72px 24px 96px" }}>
          {/* ── ヒーロー ── */}
          <div style={{ marginBottom: 44 }}>

            <LogoWordmark
              style={{
                width: 220,
                height: "auto",
                color: "var(--c-plum)",
                display: "block",
                margin: "0 auto",
              }}
            />

            <p
              style={{
                fontSize: "1.25rem",
                color: "var(--c-teal-green)",
                textAlign: "center",
                margin: "18px 0",
              }}
            >
              ✶
            </p>

            {/* 見出し・導入（2026-12-21 依頼者確定） */}
            <h1
              style={{
                fontFamily: "var(--font-shuei)",
                fontSize: "1.25rem",
                fontWeight: 600,
                color: "var(--c-teal)",
                lineHeight: 1.8,
                textAlign: "center",
              }}
            >
              お申し込みフォーム
            </h1>
            <p
              style={{
                fontSize: "0.8125rem",
                color: "var(--c-teal)",
                lineHeight: 1.8,
                textAlign: "center",
                marginTop: 4,
              }}
            >
              【鑑定チケット】個別鑑定書＋2027年 年間星読み
            </p>
            <p
              style={{
                fontSize: "0.8125rem",
                color: "var(--c-teal-green)",
                lineHeight: 1.9,
                textAlign: "center",
                marginTop: 16,
              }}
            >
              このフォームは、STORES で上記の商品をご購入いただいた方のためのものです。
              ご購入後のオーダー番号と、鑑定書の作成に必要な出生情報をご入力ください。
            </p>
          </div>

          <div>

            {formError && (
              <div
                style={{
                  background: "#fff0f0",
                  border: "1px solid #fca5a5",
                  color: "#b91c1c",
                  borderRadius: 8,
                  padding: "12px 16px",
                  marginBottom: 24,
                  fontSize: "0.875rem",
                  lineHeight: 1.7,
                }}
              >
                {formError}
              </div>
            )}


            <div style={{ marginBottom: 24 }}>
              <label htmlFor="annual-order" style={{ ...legendStyle, display: "block" }}>
                STORES のオーダー番号（10桁の数字） <span style={{ color: "var(--c-pink)" }}>*</span>
              </label>
              <input
                id="annual-order"
                type="text"
                inputMode="numeric"
                value={orderNumber}
                onChange={(e) => setOrderNumber(e.target.value)}
                className="placeholder:text-c-teal-green"
                style={{ ...selectStyle, padding: "0 16px" }}
                autoComplete="off"
              />
              {fieldErrors.order && <p style={fieldErrorStyle}>{fieldErrors.order}</p>}
            </div>

            <div style={{ marginBottom: 24 }}>
              <label htmlFor="annual-name" style={{ ...legendStyle, display: "block" }}>
                お名前（鑑定書での呼び名） <span style={{ color: "var(--c-pink)" }}>*</span>
              </label>
              <input
                id="annual-name"
                type="text"
                autoComplete="name"
                value={callName}
                onChange={(e) => setCallName(e.target.value)}
                className="placeholder:text-c-teal-green"
                style={{ ...selectStyle, padding: "0 16px" }}
              />
              <p style={helpTextStyle}>鑑定書の表紙などにそのまま載ります。</p>
              {fieldErrors.name && <p style={fieldErrorStyle}>{fieldErrors.name}</p>}
            </div>

            <div style={{ marginBottom: 24 }}>
              <label htmlFor="annual-email" style={{ ...legendStyle, display: "block" }}>
                メールアドレス（鑑定書のお届け先） <span style={{ color: "var(--c-pink)" }}>*</span>
              </label>
              <input
                id="annual-email"
                type="email"
                inputMode="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="例：parama@example.com"
                className="placeholder:text-c-teal-green"
                style={{ ...selectStyle, padding: "0 16px" }}
              />
              {fieldErrors.email && <p style={fieldErrorStyle}>{fieldErrors.email}</p>}
              <label
                htmlFor="annual-email-confirm"
                style={{ ...legendStyle, display: "block", marginTop: 14 }}
              >
                メールアドレス（確認用） <span style={{ color: "var(--c-pink)" }}>*</span>
              </label>
              <input
                id="annual-email-confirm"
                type="email"
                inputMode="email"
                autoComplete="off"
                value={emailConfirm}
                onChange={(e) => setEmailConfirm(e.target.value)}
                placeholder="もう一度ご入力ください"
                className="placeholder:text-c-teal-green"
                style={{ ...selectStyle, padding: "0 16px" }}
              />
              <p style={helpTextStyle}>打ち間違いを防ぐため、同じものをもう一度ご入力ください。</p>
              {fieldErrors.emailConfirm && (
                <p style={fieldErrorStyle}>{fieldErrors.emailConfirm}</p>
              )}
            </div>

            {/* 1. 生年月日 */}
            <fieldset style={{ border: "none", padding: 0, marginBottom: 24 }}>
              <legend style={legendStyle}>
                生年月日 <span style={{ color: "var(--c-pink)" }}>*</span>
              </legend>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                <select value={year} onChange={(e) => setYear(e.target.value)} style={selectStyle}>
                  <option value="">年</option>
                  {years.map((y) => (
                    <option key={y} value={y}>{y}年</option>
                  ))}
                </select>
                <select value={month} onChange={(e) => setMonth(e.target.value)} style={selectStyle}>
                  <option value="">月</option>
                  {months.map((m) => (
                    <option key={m} value={m}>{m}月</option>
                  ))}
                </select>
                <select value={day} onChange={(e) => setDay(e.target.value)} style={selectStyle}>
                  <option value="">日</option>
                  {days.map((d) => (
                    <option key={d} value={d}>{d}日</option>
                  ))}
                </select>
              </div>
              {fieldErrors.birth && <p style={fieldErrorStyle}>{fieldErrors.birth}</p>}
            </fieldset>

            {/* 出生時刻（必須。「不明」の選択肢は置かない） */}
            <fieldset style={{ border: "none", padding: 0, marginBottom: 24 }}>
              <legend style={legendStyle}>
                出生時刻（24時間表記） <span style={{ color: "var(--c-pink)" }}>*</span>
              </legend>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <select value={hour} onChange={(e) => setHour(e.target.value)} style={selectStyle}>
                  <option value="">時</option>
                  {hours.map((h) => (
                    <option key={h} value={h}>{String(h).padStart(2, "0")}時</option>
                  ))}
                </select>
                <select
                  value={minute}
                  onChange={(e) => setMinute(e.target.value)}
                  style={selectStyle}
                >
                  <option value="">分</option>
                  {minutes.map((m) => (
                    <option key={m} value={m}>{String(m).padStart(2, "0")}分</option>
                  ))}
                </select>
              </div>
              {/* 対象外の案内（2026-12-21 依頼者確定） */}
              <p style={helpTextStyle}>
                出生時刻や出生地がわからない場合、時期が算出できないため、この鑑定の対象外となります。
                ご不明な点は{" "}
                <a href={`mailto:${CONTACT_EMAIL}`} style={{ textDecoration: "underline" }}>
                  {CONTACT_EMAIL}
                </a>{" "}
                までご連絡ください。
              </p>
              {fieldErrors.time && <p style={fieldErrorStyle}>{fieldErrors.time}</p>}
            </fieldset>

            {/* 3. 出生地 */}
            <fieldset style={{ border: "none", padding: 0, marginBottom: 32 }}>
              <legend style={legendStyle}>
                出生地 <span style={{ color: "var(--c-pink)" }}>*</span>
              </legend>
              <input
                type="text"
                value={birthPlace}
                onChange={(e) => {
                  setBirthPlace(e.target.value);
                  birthPlaceRef.current = e.target.value;
                  setPlaceResolution(null);
                  setSelectedPlace(null);
                }}
                placeholder="例：仙台市、東京都世田谷区"
                list="annual-city-list"
                className="placeholder:text-c-teal-green"
                style={{ ...selectStyle, padding: "0 16px" }}
              />
              <datalist id="annual-city-list">
                {cityNames.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <p style={helpTextStyle}>
                市区町村までで十分です。住所を丸ごと貼り付けても、番地以下は参照しません。
                <br />
                昔の市町村名（例：保谷市）や緯経度（例：35.68, 139.76）でも調べられます。
              </p>

              {/* 一意に決まったとき。どこで計算するかを必ず見せる */}
              {placeResolution?.kind === "coords" && (
                <p style={placeConfirmStyle}>
                  <strong>{placeResolution.label}</strong> として計算します
                </p>
              )}
              {selectedPlace && (
                <p style={placeConfirmStyle}>
                  <strong>{municipalityLabel(selectedPlace)}</strong> として計算します
                </p>
              )}

              {/* 同名の市区町村が複数あるとき。黙ってどれかに寄せず、必ず選んでもらう */}
              {placeResolution?.kind === "ambiguous" && !selectedPlace && (
                <div style={{ marginTop: 10 }}>
                  <p style={{ fontSize: "0.75rem", color: "var(--c-teal-green)", marginBottom: 8 }}>
                    同じ名前の市区町村が{placeResolution.candidates.length}つあります。お選びください。
                  </p>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {placeResolution.candidates.map((candidate) => (
                      <button
                        // 同名で場所が違う候補（旧・新治村など）があるため座標まで含めて一意にする
                        key={`${candidate.pref}${candidate.county}${candidate.name}${candidate.lat},${candidate.lng}`}
                        type="button"
                        onClick={() => setSelectedPlace(candidate)}
                        style={{
                          minHeight: 44,
                          padding: "10px 14px",
                          borderRadius: 8,
                          border: "1px solid var(--border)",
                          background: "white",
                          color: "var(--c-teal-deep)",
                          fontSize: "0.8125rem",
                          textAlign: "left",
                          cursor: "pointer",
                        }}
                      >
                        {municipalityLabel(candidate)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* 解決できない地名は送信前に知らせる（送ってしまうと誤った場所で計算されるため） */}
              {placeResolution?.kind === "unknown" && !fieldErrors.place && (
                <p style={fieldErrorStyle}>
                  {placeResolution.reason === "lookup-failed"
                    ? "出生地を確認できませんでした。通信環境をご確認のうえ、少し時間をおいてお試しください。"
                    : "この地名は見つかりませんでした。現在の市区町村名でお試しください（例：東京都西東京市、仙台市）。"}
                </p>
              )}

              {fieldErrors.place && <p style={fieldErrorStyle}>{fieldErrors.place}</p>}
            </fieldset>

            {/* 深掘りテーマ（5択・単一選択） */}
            <fieldset style={{ border: "none", padding: 0, marginBottom: 32 }}>
              <legend style={legendStyle}>
                深掘りテーマ（ひとつだけお選びください）{" "}
                <span style={{ color: "var(--c-pink)" }}>*</span>
              </legend>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {THEMES.map((item) => {
                  const selected = theme === item.id;
                  return (
                    <label
                      key={item.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        minHeight: 44,
                        padding: "12px 14px",
                        borderRadius: 10,
                        border: "1px solid",
                        borderColor: selected ? "var(--c-teal)" : "var(--border)",
                        background: selected ? "var(--c-cream-2)" : "white",
                        cursor: "pointer",
                        transition: "border-color 0.15s, background 0.15s",
                      }}
                    >
                      <input
                        type="radio"
                        name="theme"
                        value={item.id}
                        checked={selected}
                        onChange={() => setTheme(item.id)}
                        style={{ accentColor: "var(--c-teal)" }}
                      />
                      <span
                        style={{
                          fontSize: "0.875rem",
                          fontWeight: 500,
                          color: "var(--c-teal-deep)",
                          lineHeight: 1.5,
                        }}
                      >
                        {item.label}
                        <span
                          style={{
                            display: "block",
                            fontSize: "0.75rem",
                            fontWeight: 400,
                            color: "var(--c-teal-green)",
                          }}
                        >
                          {item.note}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              {fieldErrors.theme && <p style={fieldErrorStyle}>{fieldErrors.theme}</p>}
            </fieldset>

            {/* いま気になっていること（任意・200字まで） */}
            <div style={{ marginBottom: 32 }}>
              <label htmlFor="annual-concern" style={{ ...legendStyle, display: "block" }}>
                いま気になっていること。上記テーマの補足としてお書きください（任意）
              </label>
              <textarea
                id="annual-concern"
                rows={5}
                value={concern}
                onChange={(e) => setConcern(e.target.value)}
                className="placeholder:text-c-teal-green"
                style={{
                  ...selectStyle,
                  height: "auto",
                  padding: "10px 16px",
                  lineHeight: 1.7,
                  resize: "vertical",
                }}
              />
              <p
                style={{
                  ...helpTextStyle,
                  color: concernLength > CONCERN_MAX ? "#b91c1c" : "var(--c-teal-green)",
                }}
              >
                残り {CONCERN_MAX - concernLength} 字（{CONCERN_MAX}字まで）
              </p>
              {fieldErrors.concern && <p style={fieldErrorStyle}>{fieldErrors.concern}</p>}
            </div>

            {/* 同意（必須）。文面は 2026-12-21 依頼者確定 */}
            <div style={{ marginBottom: 20 }}>
              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  cursor: "pointer",
                  fontSize: "0.8125rem",
                  color: "var(--c-teal-deep)",
                  lineHeight: 1.8,
                }}
              >
                <input
                  type="checkbox"
                  checked={agreed}
                  onChange={(e) => setAgreed(e.target.checked)}
                  style={{ marginTop: 5, accentColor: "var(--c-teal)" }}
                />
                <span>
                  鑑定は自己理解のための参考にするもので、医療・法律・投資などに関して助言、判断を行うものでないことを理解しています。
                  キャンセルは鑑定書の作成着手前に限り全額返金とし、着手後はお受けできません。これらに同意します。{" "}
                  <span style={{ color: "var(--c-pink)" }}>*</span>
                </span>
              </label>
              <p style={helpTextStyle}>
                なお、個人情報の取り扱いは、{" "}
                <Link href="/legal/privacy" style={{ textDecoration: "underline" }}>
                  プライバシーポリシー
                </Link>
                をご確認ください。
              </p>
              {fieldErrors.agreed && <p style={fieldErrorStyle}>{fieldErrors.agreed}</p>}
            </div>

            {/* お客様の声の匿名掲載（任意・初期値オフ） */}
            <div style={{ marginBottom: 32 }}>
              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  cursor: "pointer",
                  fontSize: "0.8125rem",
                  color: "var(--c-teal-deep)",
                  lineHeight: 1.8,
                }}
              >
                <input
                  type="checkbox"
                  checked={testimonialOk}
                  onChange={(e) => setTestimonialOk(e.target.checked)}
                  style={{ marginTop: 5, accentColor: "var(--c-teal)" }}
                />
                <span>お客様の声として、感想を匿名で掲載させていただくことがあります。これについて同意します（任意）</span>
              </label>
            </div>

            {/* 6. Turnstile + 送信 */}
            <div style={{ display: "flex", justifyContent: "center", marginBottom: 20 }}>
              <div ref={turnstileRef} />
            </div>
            {fieldErrors.turnstile && (
              <p style={{ ...fieldErrorStyle, textAlign: "center", marginBottom: 16 }}>
                {fieldErrors.turnstile}
              </p>
            )}

            <button
              type="button"
              onClick={handleSubmit}
              className="pillBtn"
              style={isComplete ? undefined : { filter: "grayscale(0.7)", opacity: 0.7 }}
            >
              申し込む
            </button>
          </div>
        </div>
      </main>
      <Footer />
    </>
  );
}
