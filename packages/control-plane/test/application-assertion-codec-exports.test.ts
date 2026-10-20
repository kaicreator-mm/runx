import { describe, expect, it } from "vitest";
import { applicationAssertionProof as shared, applicationAssertionSigningInput as bytes,
  applicationSubjectBindingInput as subject, APPLICATION_SUBJECT_BINDING_DOMAIN as domain } from "@ecf/contracts";
import { applicationAssertionProof as legacy, applicationAssertionSigningInput as oldBytes,
  applicationSubjectBindingInput as oldSubject, APPLICATION_SUBJECT_BINDING_DOMAIN as oldDomain } from "../src/application-gateway.ts";
describe("CQ02 preserved CP public byte exports",()=>it("uses identical shared values",()=>{
 expect(legacy).toBe(shared);expect(oldBytes).toBe(bytes);expect(oldSubject).toBe(subject);
 expect(oldDomain).toBe(domain);
}));
