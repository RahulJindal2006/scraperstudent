import { AppShell } from "@/components/AppShell";
import { NewSearch } from "@/components/NewSearch";

export default function Home() {
  return (
    <AppShell section="search">
      <NewSearch />
    </AppShell>
  );
}
