import Link from "next/link";
import MessageForm from "@/components/features/MessageForm";
import NavBar from "@/components/ui/NavBar";
import { dropMessage } from "./actions";

export default function Home() {
  return (
    <div className="flex flex-1 flex-col">
      <NavBar>
        <span className="wordmark">PlateDrop</span>
        <Link href="/login" className="btn-plain text-body active:opacity-60">
          Anmelden
        </Link>
      </NavBar>

      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col px-4 pt-10 pb-8">
        <h1 className="large-title">Ein Zettel an die Scheibe, nur digital.</h1>
        <p className="mt-3 mb-8 max-w-[34ch] text-body text-secondary">
          Kennzeichen eintippen, Grund wählen, senden. Anonym und ohne Konto, an jedes deutsche
          Kennzeichen.
        </p>
        <MessageForm action={dropMessage} />
      </main>
    </div>
  );
}
