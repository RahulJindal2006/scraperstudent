import { Suspense } from "react";
import { DemoSignIn } from "@/components/DemoSignIn";

/** Demo mode only: stands in for a provider's sign-in page. */
export default function DemoSignInPage() {
  return (
    <main className="mx-auto max-w-[30rem] px-5 pt-[14vh]">
      <Suspense>
        <DemoSignIn />
      </Suspense>
    </main>
  );
}
