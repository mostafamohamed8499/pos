"use client";

import { useEffect } from "react";
import { forgetSignedInData } from "@/features/pos/offline/db";

/** On the login page: clears the till's cached page and member keys left by the last session. */
export function ForgetTillSecrets() {
  useEffect(() => {
    void forgetSignedInData();
  }, []);
  return null;
}
