// A wrong file next to good ones (S14 #83): the good ones stay, the refused ones are named.
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/api", () => ({ default: { post, defaults: {} } }));
vi.mock("@/lib/permissions", () => ({ can: () => true, cap: () => true }));

import AttachmentUpload from "@/components/AttachmentUpload";
import { AttachmentPicker } from "./AttachmentPicker";

const file = (name: string, type: string, size = 10) => {
  const f = new File(["x"], name, { type });
  Object.defineProperty(f, "size", { value: size });
  return f;
};
const mixed = [
  file("nota.png", "image/png"),
  file("jahat.exe", "application/x-msdownload"),
  file("besar.pdf", "application/pdf", 6 * 1024 * 1024),
];
const refused = '"jahat.exe" tidak dilampirkan: bukan JPG, PNG, WebP, atau PDF. "besar.pdf" tidak dilampirkan: lebih dari 5 MB.';

function Picker({ filled = 0 }: { filled?: number }) {
  const [files, setFiles] = useState<File[]>(Array.from({ length: filled }, (_, i) => file(`lama-${i}.png`, "image/png")));
  return <AttachmentPicker saved={[]} pending={files} onPendingChange={setFiles} />;
}
const pick = (files: File[]) => fireEvent.change(screen.getByLabelText("Pilih file lampiran"), { target: { files } });

describe("attachments: good and wrong files together (83)", () => {
  it("a payment request keeps the good file and names the others", () => {
    render(<Picker />);
    pick(mixed);
    expect(screen.getByText("nota.png")).toBeInTheDocument();
    expect(screen.queryByText("jahat.exe")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(refused);
  });

  it("fills up to the maximum and names what no longer fits", () => {
    render(<Picker filled={9} />);
    pick([file("a.png", "image/png"), file("b.png", "image/png")]);
    expect(screen.getByText("a.png")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent('"b.png" tidak dilampirkan: jumlah file sudah maksimal.');
  });

  it("the shared box uploads the good file, still names the others afterwards, and does not ask for a transfer slip", async () => {
    post.mockResolvedValue({ data: [] });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AttachmentUpload referenceType="goods_receipt" referenceId="gr-1" />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button")).toHaveTextContent("Seret file ke sini atau klik untuk memilih");
    pick(mixed);
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect((post.mock.calls[0][1] as FormData).getAll("files").map((f) => (f as File).name)).toEqual(["nota.png"]);
    await waitFor(() => expect(screen.getByRole("button", { name: /Seret file/ })).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent(refused);
  });
});
