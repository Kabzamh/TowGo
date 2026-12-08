import { useEffect } from "react";
import { BrowserRouter, Routes, Route, useLocation, useNavigationType } from "react-router-dom";
import { ControlProvider, NewsProvider, SavedProvider } from "./lib/providers";
import { BackToTop, MobileNav, PendingPill, SiteFooter, SiteHeader } from "./components";
import { HomePage } from "./pages-home";
import { LatestPage, SavedPage, SearchPage, SectionPage, StoryPage, TagPage } from "./pages-news";
import { AboutPage, NotFoundPage, PrivacyPage, TermsPage } from "./pages-info";
import { PartyResultsPage, ResultsPage, SeatsPage } from "./pages-results";

function ScrollRestore() {
  const { pathname, hash } = useLocation();
  const navType = useNavigationType();
  useEffect(() => {
    if (navType !== "POP") {
      const el = hash ? document.getElementById(hash.slice(1)) : null;
      if (el) el.scrollIntoView(); else window.scrollTo(0, 0);
    }
  }, [pathname, hash, navType]);
  return null;
}
function NewsroomMoved() {
  return <div className="wrap max-w-[720px] pt-7 md:pt-10"><h1 className="text-4xl font-black uppercase">Newsroom tools have moved</h1><p className="mt-4 text-[17px] text-body">The old browser-only tools have been retired. Use the connected newsroom CMS for stories, staff accounts and adverts.</p><p className="mt-3 text-[15px] text-muted">Existing browser display settings remain in effect on this device, but can no longer be changed from this page.</p><a href="https://cms.180news.co.za/" className="mt-6 inline-flex h-12 items-center bg-brand px-6 font-extrabold text-white">Open the newsroom CMS</a></div>;
}
function Layout() {
  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main" className="sr-only z-[60] bg-navy px-4 py-3 font-bold text-white focus:not-sr-only focus:fixed focus:left-3 focus:top-3">Skip to content</a>
      <SiteHeader />
      <PendingPill />
      <main id="main" tabIndex={-1} className="flex-1 outline-none">
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/latest" element={<LatestPage />} />
          <Route path="/section/:slug" element={<SectionPage />} />
          <Route path="/story/:id" element={<StoryPage />} />
          <Route path="/search" element={<SearchPage />} />
          <Route path="/saved" element={<SavedPage />} />
          <Route path="/about" element={<AboutPage />} />
          <Route path="/policy" element={<PrivacyPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/submit" element={<NewsroomMoved />} />
          <Route path="/control" element={<NewsroomMoved />} />
          <Route path="/admin/*" element={<NewsroomMoved />} />
          <Route path="/tag/:tag" element={<TagPage />} />
          <Route path="/results" element={<ResultsPage />} />
          <Route path="/results/seats" element={<SeatsPage />} />
          <Route path="/results/party" element={<PartyResultsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </main>
      <SiteFooter />
      <MobileNav />
      <BackToTop />
    </div>
  );
}
export default function App() {
  return (
    <BrowserRouter>
        <ControlProvider>
          <NewsProvider>
            <SavedProvider>
              <ScrollRestore />
              <Layout />
            </SavedProvider>
          </NewsProvider>
        </ControlProvider>
    </BrowserRouter>
  );
}
