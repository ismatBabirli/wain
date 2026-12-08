import { describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@/lib/transport", () => ({
  LOCAL: "local",
  splitPath: (path: string) => {
    const m = /^wain:\/\/([^/]+)(\/.*)$/.exec(path);
    return m ? { server: m[1], path: m[2] } : { server: "local", path };
  },
  invoke: (...args: unknown[]) => invoke(...args),
  listen: () => Promise.resolve(() => {}),
}));

import { forget, keepUploading, MAX_UPLOAD_BYTES, upload, uploadCloudReply } from "@/lib/uploads";

describe("upload", () => {
  it("sends a file once, and again only after it failed", async () => {
    invoke.mockReset();
    invoke.mockRejectedValueOnce("connection reset").mockResolvedValueOnce("/srv/a.png");

    await expect(upload("vps", "/a.png", 10)).rejects.toBe("connection reset");
    const retried = upload("vps", "/a.png", 10);
    expect(upload("vps", "/a.png", 10)).toBe(retried);
    await expect(retried).resolves.toBe("/srv/a.png");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("passes a server's own copy through, and never confuses it with a local file", async () => {
    invoke.mockReset();
    invoke.mockResolvedValueOnce("/srv/ctx.txt");

    await expect(upload("vps", "wain://vps/tmp/ctx.txt", 10)).resolves.toBe("/tmp/ctx.txt");
    await expect(upload("box", "wain://vps/tmp/ctx.txt", 10)).rejects.toThrow();
    // The same path on this Mac is still read and sent.
    await expect(upload("vps", "/tmp/ctx.txt", 10)).resolves.toBe("/srv/ctx.txt");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("sends a file again once a send has used it", async () => {
    invoke.mockReset();
    invoke.mockResolvedValueOnce("/srv/1/b.txt").mockResolvedValueOnce("/srv/2/b.txt");

    await expect(upload("vps", "/b.txt", 10)).resolves.toBe("/srv/1/b.txt");
    forget("vps", ["/b.txt"]);
    await expect(upload("vps", "/b.txt", 10)).resolves.toBe("/srv/2/b.txt");
  });

  it("retries an expired remote pin by uploading the same frozen source", async () => {
    invoke.mockReset();
    invoke.mockResolvedValueOnce("/srv/expired/evidence.txt").mockResolvedValueOnce("/srv/fresh/evidence.txt");
    const files = [{ path: "/draft-snapshots/message/evidence.txt", size: 10 }];
    const pin = vi.fn<(paths: string[]) => Promise<string[]>>()
      .mockRejectedValueOnce(new Error("The temporary upload expired"))
      .mockResolvedValueOnce(["wain://vps/frozen/message/evidence.txt"]);

    await expect(uploadCloudReply("vps", files, pin)).rejects.toThrow("expired");
    await expect(uploadCloudReply("vps", files, pin)).resolves.toEqual(["wain://vps/frozen/message/evidence.txt"]);
    expect(pin.mock.calls).toEqual([[["/srv/expired/evidence.txt"]], [["/srv/fresh/evidence.txt"]]]);
    expect(invoke).toHaveBeenCalledTimes(2);
    for (const [command, args, routedTo] of invoke.mock.calls) {
      expect(command).toBe("upload_attachment");
      expect(args).toMatchObject({ server: "vps", path: files[0].path });
      expect(routedTo).toBe("local");
    }
  });

  it.each(["completed", "still settling"])("retries both frozen files when the first upload is %s and the second fails", async (firstUpload) => {
    invoke.mockReset();
    const dir = firstUpload === "completed" ? "completed-batch" : "settling-batch";
    const files = [
      { path: `/draft-snapshots/${dir}/first.txt`, size: 10 },
      { path: `/draft-snapshots/${dir}/second.txt`, size: 20 },
    ];
    let finishOldUpload!: (path: string) => void;
    const oldUpload = new Promise<string>((resolve) => { finishOldUpload = resolve; });
    const expired = "/srv/expired/first.txt";
    const fresh = ["/srv/fresh/first.txt", "/srv/fresh/second.txt"];
    invoke
      .mockReturnValueOnce(oldUpload)
      .mockRejectedValueOnce(new Error("The second upload disconnected"))
      .mockResolvedValueOnce(fresh[0])
      .mockResolvedValueOnce(fresh[1]);
    const pin = vi.fn(async (paths: string[]) => {
      if (paths.includes(expired)) throw new Error("The first upload expired");
      return paths;
    });

    if (firstUpload === "completed") finishOldUpload(expired);
    await expect(uploadCloudReply("vps", files, pin)).rejects.toThrow("disconnected");
    expect(pin).not.toHaveBeenCalled();

    const retry = uploadCloudReply("vps", files, pin);
    if (firstUpload === "still settling") finishOldUpload(expired);
    await expect(retry).resolves.toEqual(fresh);
    expect(pin).toHaveBeenCalledExactlyOnceWith(fresh);
    expect(invoke.mock.calls.map(([, args]) => args.path)).toEqual([
      files[0].path, files[1].path, files[0].path, files[1].path,
    ]);
  });

  it("lets a forgotten transfer's late failure say nothing about its replacement", async () => {
    invoke.mockReset();
    let failFirst!: (e: string) => void;
    invoke
      .mockReturnValueOnce(new Promise((_, reject) => (failFirst = reject)))
      .mockResolvedValueOnce("/srv/c.log");

    const first = upload("vps", "/c.log", 10);
    forget("vps", ["/c.log"]);
    const second = upload("vps", "/c.log", 10);
    failFirst("reset");
    await expect(first).rejects.toBe("reset");
    await expect(second).resolves.toBe("/srv/c.log");
    // Still the replacement's upload, not restarted on the old error.
    expect(upload("vps", "/c.log", 10)).toBe(second);
  });

  it("starts a pinned file again when forgotten, and a removed one never", async () => {
    invoke.mockReset();
    invoke.mockResolvedValue("/srv/d.png");

    let pinned = [{ path: "/d.png", size: 10 }];
    const stop = keepUploading("vps", () => pinned);
    await upload("vps", "/d.png", 10);
    forget("vps", ["/d.png"]);
    expect(invoke).toHaveBeenCalledTimes(2);

    // Taken off the tray before the tray re-renders: forgotten, and left so.
    pinned = [];
    forget("vps", ["/d.png"]);
    expect(invoke).toHaveBeenCalledTimes(2);
    stop();
  });

  it("refuses a file over the cap without sending it", async () => {
    invoke.mockReset();
    await expect(upload("vps", "/big.mov", MAX_UPLOAD_BYTES + 1)).rejects.toThrow("100MB");
    expect(invoke).not.toHaveBeenCalled();
  });
});
