import { LoginForm } from "@/components/LoginForm";

export default function LoginPage() {
  return (
    <main className="mx-auto max-w-[26rem] px-5 pt-[12vh]">
      <p className="text-[1.25rem] font-extrabold tracking-tight">ScraperStudent</p>
      <div className="mt-6">
        <LoginForm />
      </div>
    </main>
  );
}
