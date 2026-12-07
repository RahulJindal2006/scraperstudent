import { Suspense } from "react";
import { Connected } from "@/components/Connected";

/** The page a sign-in tab lands on when it is done. */
export default function ConnectedPage() {
  return (
    <main className="mx-auto max-w-[30rem] px-5 pt-[14vh]">
      <p className="text-[1.25rem] font-extrabold tracking-tight">ScraperStudent</p>
      <Suspense>
        <Connected />
      </Suspense>
    </main>
  );
}
