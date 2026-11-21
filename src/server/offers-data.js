/* SmartRateFind partner offers, one list per industry. Source: owner's "Auto Data01.xlsx" (names + tracking
 * links, 2026-11-11) with descriptions/logos from the earlier TrueRateGuide offer files.
 *
 * Copy rules (Meta ad rules + FTC): no "guaranteed", no unattributed savings claims, no lines that assert
 * the reader's personal attributes ("are a homeowner"), partner claims attributed to the partner,
 * and each industry carries the disclosure it needs. name is what visitors see (no insurance words, owner 2026-11-21);
 * adminName, when set, is the partner's real name for the admin panel only (never sent to the browser). Set paused:true to hide an offer without deleting it.
 */
export const VERTICALS = {
  "auto-insurance": {
    label: "Car rates",
    title: "Car rate offers",
    heading: "Compare car rate offers",
    intro: "The same car can be priced hundreds of dollars a year apart by different providers. Each partner below shows its own rates. It's free to compare and you don't have to buy anything.",
    disclosure: "Rates, plans and savings are set by each provider or partner and depend on your driving profile, vehicle and location. SmartRateFind is an independent comparison service and does not sell anything itself.",
    offers: [
      { id: "fastinsurerates", name: "Rate comparison partner", adminName: "FastInsureRates", url: "https://fbt.smartratefind.com/m7DH9aKI", cta: "Compare Free Rates",
        // two Spunkstats shortlinks for the same offer: a = Facebook / Meta ads (utm_content=a), b = WhatsApp (utm_content=b)
        urlWhatsapp: "https://fbt.smartratefind.com/OzefkFJA",
        // hosts the tracking link redirects through (checked 2026-11-19); landing pages pre-open connections to them
        warm: ["wetlandaerowillow.com", "no2ci5lis.com", "www.fastinsurerates.com"],
        monogram: "FR", badge: "Comparison site",
        tagline: "Answer a few quick questions and compare rates from several providers. Free, and you never have to buy.",
        features: ["One short form, then rates from several providers", "Free to compare, no obligation", "You buy from the provider you pick, if any"],
        fine: "You continue on our partner's site. Rates, plans and eligibility are set by each provider." },
      { id: "policyplug", name: "Car rate partner", adminName: "Policy Plug", url: "https://fbt.smartratefind.com/lewjCh9v", cta: "Compare Free Rates",
        monogram: "PP", badge: "Comparison site", tagline: "Free to compare · No obligation · Takes about 2 minutes" },
      { id: "libertymutual", name: "Liberty Mutual", url: "https://fbt.smartratefind.com/7HYwSLAi", cta: "Check My Rate",
        logo: "liberty-mutual-wordmark.svg", tagline: "Only pay for what you actually need. A personalized rate takes about two minutes.",
        features: ["A free, personalized rate in about two minutes",
          "Customers who switched and reported savings saved $700 on average, according to Liberty Mutual"],
        fine: "Savings figure is Liberty Mutual's own national average for customers who switched and reported savings; individual savings vary." },
      { id: "compare", name: "Compare.com", url: "https://fbt.smartratefind.com/nfZUi8x7", paused: true,   // tracking link dead since 2026-11 (redirects to a parked domain)
        cta: "Compare Free Rates",
        logo: "compare-com.png", tagline: "Comparing rates is free, and you are never required to buy anything.",
        features: ["One form, then rates from several providers",
          "Free to compare, no obligation",
          "You buy from the provider you pick, not from Compare.com"] },
      { id: "autoquote", name: "AutoQuote", url: "https://fbt.smartratefind.com/b7kJGjQY", cta: "See Rates In My Area",
        monogram: "AQ", badge: "Comparison site",
        tagline: "Opens a list of providers in your area, with the rate each one is showing. Free to browse and nothing obliges you to buy.",
        fine: "This opens AutoQuote, a comparison marketplace. The providers listed are chosen by its advertising system and change over time. Each provider sets its own price, plan and eligibility." },
    ],
  },
  "debt-relief": {
    // owner, 2026-11-21: no financial services anywhere on the public site. Kept (not deleted) so old leads, clicks
    // and admin reports still resolve; hidden => /offers/debt-relief, /get-quotes/debt-relief and its API go home.
    hidden: true,
    label: "Debt relief",
    title: "Debt relief offers",
    heading: "Compare debt relief options",
    intro: "Programs that work with creditors on unsecured debt, such as credit cards. A free consultation explains the costs before you enroll.",
    disclosure: "Debt relief programs are not right for everyone and not all debts are eligible. Settlement can take 24 to 48 months, fees are charged only after a debt is settled, and settling debt can hurt your credit score and may have tax consequences. Results vary. SmartRateFind is not a debt relief provider and may be compensated when you request a consultation.",
    offers: [
      { id: "ndr", name: "National Debt Relief", url: "https://fbt.smartratefind.com/kOBwuZFj", cta: "Check If I Qualify",
        logo: "national-debt-relief.png", tagline: "Their team works with your creditors to settle enrolled debts for less than the full balance owed.",
        features: ["Programs typically take 24 to 48 months, according to National Debt Relief", "For $10,000 or more in unsecured debt", "One monthly program payment instead of several card bills"] },
      { id: "jgwent", name: "JG Wentworth Debt Relief", url: "https://fbt.smartratefind.com/l9bEkist", cta: "Get My Free Consultation",
        logo: "jg-wentworth.png", tagline: "Explore debt relief with JG Wentworth and see a plan for unsecured debt.",
        features: ["For $20,000 or more in unsecured debt such as credit cards", "One payment replaces several card bills while balances are negotiated", "Free consultation, no obligation to enroll"] },
      { id: "firstadvantage", name: "First Advantage Credit Card Debt Relief", url: "https://fbt.smartratefind.com/2qoO5De4", cta: "Check My Options",
        logo: "firstadvantage.png", tagline: "See which debt relief options may fit your total credit card debt.",
        features: ["Checking options does not affect your credit, according to First Advantage", "Confidential consultation", "A specialist reviews your options with you before you commit"] },
    ],
  },
  "auto-warranty": {
    label: "Auto warranty",
    title: "Auto warranty offers",
    heading: "Compare vehicle protection plans",
    intro: "Vehicle service contracts help with the cost of included repairs after the factory warranty ends. Check what each plan includes and excludes.",
    disclosure: "Vehicle service contracts are not a manufacturer's warranty. What's included, price, exclusions and eligibility are set by each provider; read the contract before you buy. SmartRateFind may be compensated when you request a plan price.",
    offers: [
      { id: "carshield", name: "CarShield", url: "https://fbt.smartratefind.com/ehRjDWmd", cta: "See CarShield Plans",
        logo: "carshield.png", tagline: "Plans for older, high-mileage cars.",
        features: ["Plans for vehicles up to 300,000 miles, according to CarShield", "Use any licensed repair shop", "24/7 roadside assistance"],
        fine: "You continue on CarShield's site. What's included, price and eligibility are set by the provider." },
      { id: "endurance", name: "Endurance Auto Protection", url: "https://fbt.smartratefind.com/hxQGs04H", cta: "See Plans",
        logo: "endurance.png", tagline: "A vehicle protection plan can help with the cost of major repairs.",
        features: ["24/7 roadside assistance and a 30-day money-back guarantee, per Endurance", "Providing vehicle protection plans since 2006"] },
      { id: "vpusa", name: "Vehicle Protection USA", url: "https://fbt.smartratefind.com/wqFSQ3Dd", cta: "Check My Options",
        logo: "vehicleprotectionusa.png", tagline: "Free price check · No obligation",
        features: ["24-hour roadside assistance", "30-day money-back guarantee, per the provider", "Accepted at dealerships and by ASE-certified mechanics"] },
    ],
  },
  "home-improvement": {
    label: "Home improvement",
    title: "Home improvement offers",
    heading: "Compare home improvement estimates",
    intro: "Get free estimates from local, licensed installers and compare them before you decide.",
    disclosure: "Prices and availability are set by each contractor or partner. SmartRateFind is not a contractor and may be compensated when you request an estimate.",
    offers: [
      { id: "roof", name: "Metal Roofing Innovations", url: "https://fbt.smartratefind.com/wMSR67Yz", cta: "Get My Free Estimate",
        logo: "metal-roofing-innovations.png", tagline: "Free estimate, no obligation.",
        features: ["Matched with local, licensed installers", "Compare several estimates in one place", "Free to request an estimate"] },
    ],
  },
};

export function offerById(id) {
  for (const [vertical, v] of Object.entries(VERTICALS)) {
    const o = v.offers.find((x) => x.id === id && !x.paused);
    if (o) return { ...o, vertical };
  }
  return null;
}
