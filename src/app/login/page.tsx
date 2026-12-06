import { LoginForm } from "@/components/LoginForm";

export default function LoginPage() {
  return (
    <main className="mx-auto max-w-[26rem] px-5 pt-[12vh]">
      <p className="text-[1.25rem] font-extrabold tracking-tight">ScraperStudent</p>
      <h1 className="mt-6 text-[1.9rem] leading-tight">Sign in</h1>
      <p className="mb-6 mt-2 text-ink-soft">Your searches, your Already Contacted list and your API keys are private to your account.</p>
      <LoginForm />
    </main>
  );
}
